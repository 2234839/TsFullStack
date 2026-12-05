import { Context, Effect, Layer } from 'effect';
import { randomBytes } from 'node:crypto';
import { AppConfigService } from '../Context/AppConfig';
import { KVStore } from '../Context/KVStore';
import { parseJsonResponse } from '../util/fetchJson';
import { fail, tryOrFail } from '../util/error';
import { MSG } from '../util/constants';
import { FetchWithProxy } from '../util/github-proxy';
import { withFetchTimeout, FETCH_TIMEOUTS } from '../util/http';
import { JSON_CONTENT_HEADERS } from '../util/constants';
import { registerOAuthState, consumeOAuthStateDetail, type OAuthIntent } from './github';

/** ===== 常量定义 ===== */

/** 浏览器端授权跳转用 connect.linux.do（用户浏览器可以正常访问） */
const LINUXDO_OAUTH_URL = 'https://connect.linux.do/oauth2';
/**
 * 服务端 API 请求用 connect.linuxdo.org（备用域名，避免 Cloudflare 拦截）
 * 参考: https://linux.do/t/topic/1144530
 */
const LINUXDO_API_BASE = 'https://connect.linuxdo.org';

/** ===== 接口定义 ===== */

/** LINUX DO 用户信息 */
export interface LinuxDoUser {
  /** 用户 ID */
  id: number;
  /** 用户名 */
  username: string;
  /** 显示名称 */
  name: string;
  /** 头像 URL */
  avatar_url: string;
  /** 是否活跃 */
  active: boolean;
  /** 信任等级 0-4 */
  trust_level: number;
  /** 是否被禁言 */
  silenced: boolean;
}

/** LINUX DO token API 响应 */
interface LinuxDoTokenResponse {
  access_token: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

/** ===== 主要类实现 ===== */
export class LinuxDoAuthService extends Context.Service<
  LinuxDoAuthService,
  {
    readonly authenticate: (
      code: string,
      state?: string,
    ) => Effect.Effect<
      {
        user: LinuxDoUser;
        accessToken: string;
        /** 发起时是否为绑定意图（state 标记回传） */ bind: boolean;
        /** 发起时的意图 */ intent: OAuthIntent;
        /** bind 发起者（state 记录回传，回调校验会话一致） */ initiatorUserId?: string;
      },
      Error,
      KVStore
    >;
    readonly getAuthorizationUrl: (
      intent?: OAuthIntent,
      initiatorUserId?: string,
    ) => Effect.Effect<string, never, KVStore>;
  }
>()('LinuxDoAuthService') {}

const LinuxDoAuthLiveEffect = Effect.gen(function* () {
  const appConfig = yield* AppConfigService;
  const config = appConfig.OAuth_linuxdo;
  if (!config) {
    return yield* fail(MSG.OAUTH_LINUXDO_NOT_CONFIGURED);
  }
  const { fetchProxy } = yield* FetchWithProxy;

  /** 通过代理发起请求（国内服务器无法直接访问 connect.linuxdo.org） */
  const proxyFetch = (url: string, options: RequestInit) => {
    const proxyUrl = appConfig.ApiProxy.github;
    if (!proxyUrl) {
      return tryOrFail('LINUX DO fetch', () => fetch(url, withFetchTimeout(options, FETCH_TIMEOUTS.github)));
    }
    return Effect.gen(function* () {
      const target = new URL(proxyUrl);
      target.pathname = '/proxy';
      const response = yield* tryOrFail('LINUX DO 代理请求', () =>
        fetch(
          target,
          withFetchTimeout(
            {
              method: 'POST',
              headers: JSON_CONTENT_HEADERS,
              body: JSON.stringify({
                url,
                method: options.method ?? 'GET',
                headers: Object.fromEntries(Object.entries(options.headers ?? {}).filter(([_, v]) => v !== undefined)),
                body: typeof options.body === 'string' ? options.body : undefined,
              }),
            },
            FETCH_TIMEOUTS.github,
          ),
        ),
      );
      return response;
    });
  };

  const getAccessToken = (code: string) =>
    Effect.gen(function* () {
      if (!code?.trim()) {
        return yield* Effect.fail(new Error('Authorization code is required'));
      }

      const body = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.redirectUri,
        grant_type: 'authorization_code',
      });

      const response = yield* proxyFetch(`${LINUXDO_API_BASE}/oauth2/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      });

      const data = yield* tryOrFail('LINUX DO token 响应', () =>
        parseJsonResponse<LinuxDoTokenResponse>('LINUX DO token 响应', response),
      );

      if (data.error) {
        return yield* Effect.fail(new Error(data.error_description || `获取 token 失败: ${data.error}`));
      }

      return data.access_token;
    });

  const getUser = (accessToken: string) =>
    Effect.gen(function* () {
      const response = yield* proxyFetch(`${LINUXDO_API_BASE}/api/user`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });

      if (!response.ok) {
        return yield* Effect.fail(new Error(`获取用户信息失败: ${response.status}`));
      }

      return yield* tryOrFail('LINUX DO 用户信息', () => parseJsonResponse<LinuxDoUser>('LINUX DO 用户信息', response));
    });

  return {
    authenticate(code: string, state?: string) {
      return Effect.gen(function* () {
        /** CSRF 防护：state 必须是本服务签发且未被使用过的（一次性消费防重放）；bind = 发起时绑定意图 */
        const stateDetail = yield* consumeOAuthStateDetail(state);
        if (!stateDetail.valid) {
          return yield* Effect.fail(new Error('Invalid or expired OAuth state'));
        }
        const accessToken = yield* getAccessToken(code);
        const user = yield* getUser(accessToken);
        return {
          user,
          accessToken,
          bind: stateDetail.bind,
          intent: stateDetail.intent,
          initiatorUserId: stateDetail.initiatorUserId,
        };
      });
    },
    getAuthorizationUrl(intent: OAuthIntent = 'login', initiatorUserId?: string) {
      /** 服务端签发随机 state 并登记（intent 标记登录/绑定/合并验证意图；bind 记录发起者），回调时验证（防 CSRF 登录劫持） */
      const state = randomBytes(16).toString('hex');
      return Effect.gen(function* () {
        yield* registerOAuthState(state, intent, intent === 'bind' ? initiatorUserId : undefined);
        const params = new URLSearchParams({
          client_id: config.clientId,
          redirect_uri: config.redirectUri,
          response_type: 'code',
          scope: 'openid profile email',
          state,
        });
        return `${LINUXDO_OAUTH_URL}/authorize?${params.toString()}`;
      });
    },
  };
});

export const LinuxDoAuthLive = Layer.effect(LinuxDoAuthService, LinuxDoAuthLiveEffect);
