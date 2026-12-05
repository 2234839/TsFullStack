import { Effect } from 'effect';
import { AuthContext } from '../../Context/Auth';
import { ReqCtxService } from '../../Context/ReqCtx';
import { AppConfigService, AppConfig } from '../../Context/AppConfig';
import { MsgError, fail, tryOrFail, extractErrorMessage } from '../../util/error';
import { saveFileFromBuffer } from './file';
import { dbTry } from '../../util/dbEffect';
import { imageMimeFromExt } from '../../util/image';
import { TokenService } from '../../services/TokenService';
import { TaskService } from '../../services/TaskService';
import { ResourceService } from '../../services/ResourceService';
import { aiImageGenerateService } from '../../services/aiImageGenerateService';
import { TokenPricingCalculator } from '../../services/TokenPricingCalculator';
import { PricingConfigService } from '../../Context/PricingConfig';
import { withFetchTimeout, FETCH_TIMEOUTS } from '../../util/http';
import { TaskType, TaskStatus, ResourceType } from '../../../.zenstack/models';
import { checkTokenConsumeRate } from '../../middleware/rateLimit';
import {
  DEFAULT_IMAGE_SIZE,
  DEFAULT_IMAGE_DIMENSION,
  AI_IMAGE_PROVIDERS,
  type AiImageProvider,
  MSG,
} from '../../util/constants';

/** 日志前缀 */
const LOG_PREFIX = '[TaskApi]';

/** 收尾动作失败不改变主流程的错误，但必须留日志（禁止静默 ignore） */
function logThenIgnore<R>(program: Effect.Effect<unknown, unknown, R>, label: string): Effect.Effect<void, never, R> {
  return program.pipe(
    Effect.tapError((e) => Effect.logWarning(`${label}: ${extractErrorMessage(e)}`)),
    Effect.ignore,
  );
}

/** 图片生成参数常量 */
const MAX_PROMPT_LENGTH = 2000;
const MAX_IMAGE_COUNT = 4;
const VALID_IMAGE_SIZES = new Set([
  '1024x1024',
  '1024x768',
  '768x1024',
  '512x512',
  '1344x768',
  '768x1344',
  '864x1152',
  '1152x864',
]);
const MAX_TOKEN_COST = 1000;
const PROMPT_TRUNCATE_LENGTH = 50;
const DEFAULT_COMPRESS_QUALITY = 85;
/** 下载图片的最大字节数（50MB），防止恶意 URL 导致内存耗尽 */
const MAX_IMAGE_DOWNLOAD_BYTES = 50 * 1024 * 1024;

/** 允许的图片 URL 协议 */
const ALLOWED_URL_PROTOCOLS = ['https:', 'http:'];

/** 私有 IP 地址段正则（防止 SSRF 攻击） */
const PRIVATE_IP_PATTERNS = [
  /^127\./, // loopback
  /^10\./, // RFC1918 Class A
  /^172\.(1[6-9]|2\d|3[01])\./, // RFC1918 Class B
  /^192\.168\./, // RFC1918 Class C
  /^169\.254\./, // link-local
  /^0\.0\.0\.0$/, // all interfaces
  /^::1$/, // IPv6 loopback
  /^f[cd]\d{2}:/i, // IPv6 unique local (fc00::/7 覆盖 fc00:-fdff:)
  /^fe80:/i, // IPv6 link-local
  /^::ffff:/i, // IPv4-mapped IPv6
];

/** 校验图片 URL 是否安全（防止 SSRF） */
function validateImageUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fail(MSG.INVALID_IMAGE_URL);
  }

  if (!ALLOWED_URL_PROTOCOLS.includes(parsed.protocol)) {
    return fail(`图片URL协议不允许: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '0.0.0.0') {
    return fail(MSG.LOCAL_ADDRESS_BLOCKED);
  }
  for (const pattern of PRIVATE_IP_PATTERNS) {
    if (pattern.test(hostname)) {
      return fail(MSG.PRIVATE_IP_BLOCKED);
    }
  }
  return Effect.void;
}

/** sharp 最小类型（可选依赖，不安装时无 @types/sharp） */
interface SharpInstance {
  (input: Buffer | string): SharpPipeline;
}

/** sharp 模块缓存（避免每次调用重复 require） */
let cachedSharp: SharpInstance | null = null;
let sharpLoadAttempted = false;

function getSharp(): SharpInstance | null {
  if (!sharpLoadAttempted) {
    sharpLoadAttempted = true;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      cachedSharp = require('sharp') as SharpInstance;
    } catch {
      cachedSharp = null;
    }
  }
  return cachedSharp;
}
interface SharpPipeline {
  resize(w: number, h?: number, options?: { fit?: string; withoutEnlargement?: boolean }): SharpPipeline;
  jpeg(options?: { quality?: number }): SharpPipeline;
  png(options?: { quality?: number }): SharpPipeline;
  webp(options?: { quality?: number }): SharpPipeline;
  toBuffer(): Promise<Buffer>;
}

/** 类型守卫：检查字符串是否为合法的 AiImageProvider */
function isAiImageProvider(value: string): value is AiImageProvider {
  return (AI_IMAGE_PROVIDERS as readonly string[]).includes(value);
}

/** Provider 显示名称映射 */
const PROVIDER_LABELS = {
  qwen: '通义千问',
  dalle: 'DALL-E',
  stability: 'Stability AI',
  glm: '智谱 GLM',
} as const;

/** Provider → API Key 配置字段名映射 */
const PROVIDER_KEY_MAP: { readonly [K in AiImageProvider]: keyof NonNullable<AppConfig['aiImage']> } = {
  qwen: 'qwenApiKey',
  dalle: 'dalleApiKey',
  stability: 'stabilityApiKey',
  glm: 'glmApiKey',
};

/** 验证并规范化图片生成参数 */
const validateImageParams = (request: { prompt?: string; provider?: string; count?: number; size?: string }) =>
  Effect.gen(function* () {
    if (!request.prompt?.trim()) {
      return yield* fail(MSG.PROMPT_REQUIRED);
    }
    const prompt = request.prompt.trim()!;
    if (prompt.length > MAX_PROMPT_LENGTH) {
      return yield* fail(`提示词不能超过${MAX_PROMPT_LENGTH}字符`);
    }

    const rawProvider = request.provider ?? 'qwen';
    if (!isAiImageProvider(rawProvider)) {
      return yield* fail(`不支持的服务商${rawProvider}`);
    }
    const provider = rawProvider;

    const count = Math.floor(Math.max(1, Math.min(MAX_IMAGE_COUNT, request.count ?? 1)));
    /** DALL-E 3 API 不支持批量生成，限制为 1 */
    if (provider === 'dalle' && count > 1) {
      return yield* fail('DALL-E 3 不支持批量生成，请将数量设为 1');
    }

    const size = request.size ?? DEFAULT_IMAGE_SIZE;
    if (!VALID_IMAGE_SIZES.has(size)) {
      return yield* fail(MSG.INVALID_SIZE_FORMAT);
    }

    return { prompt, provider, count, size };
  });

/**
 * 生成 AI 图片
 */
const generateAIImage = (request: { prompt: string; provider?: AiImageProvider; count?: number; size?: string }) =>
  Effect.gen(function* () {
    const auth = yield* AuthContext;
    const ctx = yield* ReqCtxService;

    // 1. 速率限制检查（走 KVStore）
    const rateLimitResult = yield* checkTokenConsumeRate(auth.user.id);
    if (!rateLimitResult.allowed) {
      return yield* fail(MSG.RATE_LIMITED);
    }

    // 2. 参数验证
    const { prompt, provider, count, size } = yield* validateImageParams(request);

    // 3. 代币消耗计算
    const pricingConfig = yield* PricingConfigService;
    const pricingResult = TokenPricingCalculator.aiImageGeneration({ count, size, provider }, pricingConfig);
    const tokenCost = pricingResult.total;

    if (tokenCost <= 0 || tokenCost > MAX_TOKEN_COST) {
      return yield* fail(MSG.TOKEN_FEE_ERROR);
    }

    ctx.log(`${LOG_PREFIX} 代币消耗: ${tokenCost}`);

    // 4. 创建任务
    const task = yield* TaskService.createTask(auth.user.id, {
      type: TaskType.AI_IMAGE_GENERATION,
      title: `生成 AI 图片 - ${prompt.substring(0, PROMPT_TRUNCATE_LENGTH)}`,
      description: prompt,
      inputParams: { prompt, provider, count, size },
      tokenCost,
    });

    ctx.log(`${LOG_PREFIX} 创建任务 ${task.id}, 消耗 ${tokenCost} 代币`);

    // 5. 开始任务
    yield* TaskService.startTask(task.id);

    /** 6. 预扣代币：在触达 AI 服务商前完成余额检查与扣减，无余额账号在此被拒绝；失败同步标记任务 */
    const consumed = yield* TokenService.consumeTokens(auth.user.id, tokenCost, task.id).pipe(
      Effect.tapError((error) =>
        TaskService.failTask(task.id, extractErrorMessage(error)).pipe(
          Effect.tapError((e) => Effect.logWarning(`[TaskApi] 标记任务失败时出错: ${extractErrorMessage(e)}`)),
          Effect.ignore,
        ),
      ),
    );

    /** 图片生成 → 创建资源 → 完成任务 的完整管道，失败时退回预扣代币并标记任务为 failed */
    const result = yield* Effect.gen(function* () {
      const generateResult = yield* aiImageGenerateService(prompt, { provider, count, size });
      ctx.log(`${LOG_PREFIX} AI 服务返回 ${generateResult.images.length} 张图片`);

      // 7. 批量创建资源记录
      const [rawWidth, rawHeight] = size.split('x');
      /** parseInt 防御：非法格式回退到默认值 */
      const width = Math.max(1, parseInt(rawWidth ?? '') || DEFAULT_IMAGE_DIMENSION);
      const height = Math.max(1, parseInt(rawHeight ?? '') || DEFAULT_IMAGE_DIMENSION);
      const createManyResult = yield* dbTry(LOG_PREFIX, '批量创建资源', () =>
        auth.db.resource.createMany({
          data: generateResult.images.map((imageUrl: string) => ({
            userId: auth.user.id,
            type: ResourceType.IMAGE,
            title: `AI 生成图片 - ${prompt.substring(0, PROMPT_TRUNCATE_LENGTH)}`,
            metadata: {
              externalUrl: imageUrl,
              width,
              height,
              provider,
            },
            taskId: task.id,
            status: 'completed',
          })),
        }),
      );

      ctx.log(`${LOG_PREFIX} 批量创建 ${createManyResult.count} 个资源记录`);

      // 8. 完成任务
      yield* TaskService.completeTask(task.id, {
        imagesCount: generateResult.images.length,
        externalTaskId: generateResult.taskId,
      });

      ctx.log(`${LOG_PREFIX} 预扣代币已确认, total=${tokenCost}`);

      return { taskId: task.id, imagesCount: generateResult.images.length, images: generateResult.images };
    }).pipe(
      /** 失败时退回预扣代币并标记任务为 FAILED，传播原始错误 */
      Effect.tapError((error) =>
        Effect.gen(function* () {
          yield* logThenIgnore(
            TokenService.refundTokens(auth.user.id, task.id, consumed.applied),
            '[TaskApi] 退回代币失败',
          );
          yield* logThenIgnore(
            TaskService.failTask(task.id, extractErrorMessage(error)),
            '[TaskApi] 标记任务失败时出错',
          );
        }),
      ),
    );

    return result;
  });

/**
 * 选择并下载图片
 */
const selectAndDownloadImage = (request: {
  taskId: number;
  imageUrl: string;
  compressOptions?: {
    enabled: boolean;
    format?: 'jpeg' | 'png' | 'webp';
    maxSize?: { width: number; height: number };
    quality?: number;
  };
}) =>
  Effect.gen(function* () {
    const ctx = yield* ReqCtxService;

    /** taskId 必须为正整数 */
    if (
      !request.taskId ||
      typeof request.taskId !== 'number' ||
      request.taskId <= 0 ||
      !Number.isFinite(request.taskId)
    ) {
      return yield* fail(MSG.INVALID_TASK_ID);
    }

    // 1. 验证任务权限（Service 层已校验 userId，不存在或不属于当前用户则报错）
    yield* TaskService.getTask(request.taskId);

    ctx.log(`${LOG_PREFIX} 用户选择图片, taskId=${request.taskId}`);

    // 2. 校验 imageUrl 安全性（SSRF 防护）
    yield* validateImageUrl(request.imageUrl);

    // 3. 下载图片
    const imageResponse = yield* Effect.tryPromise({
      try: () => fetch(request.imageUrl, withFetchTimeout({ redirect: 'error' }, FETCH_TIMEOUTS.imageDownload)),
      catch: (error) => {
        ctx.log(LOG_PREFIX, '下载图片失败:', extractErrorMessage(error));
        if (MsgError.isMsgError(error)) return error;
        return MsgError.msg(MSG.IMAGE_DOWNLOAD_FAILED);
      },
    });

    if (!imageResponse.ok) {
      return yield* fail(`下载图片失败: ${imageResponse.statusText}`);
    }

    // 检查 Content-Length 是否超出限制
    const contentLength = imageResponse.headers.get('content-length');
    if (contentLength && Number(contentLength) > MAX_IMAGE_DOWNLOAD_BYTES) {
      return yield* fail(
        `图片文件过大 (${Math.round(Number(contentLength) / 1024 / 1024)}MB)，限制 ${MAX_IMAGE_DOWNLOAD_BYTES / 1024 / 1024}MB`,
      );
    }

    // 4. 读取图片数据
    const buffer = yield* tryOrFail('读取图片数据', () => imageResponse.arrayBuffer());

    if (buffer.byteLength > MAX_IMAGE_DOWNLOAD_BYTES) {
      return yield* fail(
        `图片文件过大 (${Math.round(buffer.byteLength / 1024 / 1024)}MB)，限制 ${MAX_IMAGE_DOWNLOAD_BYTES / 1024 / 1024}MB`,
      );
    }

    // 4. 默认使用 sharp 压缩（节省存储空间），调用方可传 { enabled: false } 跳过
    let finalBuffer: Buffer = Buffer.from(buffer);
    const compressOpts = request.compressOptions;
    if (compressOpts?.enabled !== false) {
      const quality = compressOpts?.quality ?? DEFAULT_COMPRESS_QUALITY;
      const format = compressOpts?.format ?? 'jpeg';

      /** sharp 压缩管道：模块不存在或压缩失败时降级为原图 */
      const compressionResult: Buffer = yield* Effect.tryPromise({
        try: async (): Promise<Buffer> => {
          const sharp = getSharp();
          if (!sharp) throw MsgError.msg(MSG.SHARP_NOT_INSTALLED);

          let pipeline = sharp(finalBuffer);

          // 调整尺寸
          if (compressOpts?.maxSize) {
            pipeline = pipeline.resize(compressOpts.maxSize.width, compressOpts.maxSize.height, {
              fit: 'inside',
              withoutEnlargement: true,
            });
          }

          // 选择格式和质量
          switch (format) {
            case 'jpeg':
              pipeline = pipeline.jpeg({ quality });
              break;
            case 'png':
              pipeline = pipeline.png({ quality });
              break;
            case 'webp':
              pipeline = pipeline.webp({ quality });
              break;
          }

          return pipeline.toBuffer() as Promise<Buffer>;
        },
        catch: (error) => {
          ctx.log(LOG_PREFIX, '压缩图片失败，使用原图:', extractErrorMessage(error));
          return finalBuffer;
        },
      });

      finalBuffer = compressionResult;
      ctx.log(`${LOG_PREFIX} 图片压缩完成: ${format}, 质量 ${quality}`);
    }

    // 5. 复用文件上传系统的 saveFileFromBuffer（统一路径生成、目录创建、DB 记录）
    const ext = (request.compressOptions?.format ?? 'jpg').replace('jpeg', 'jpg');
    const filename = `ai-image-${request.taskId}-${Date.now()}.${ext}`;

    const fileRecord = yield* saveFileFromBuffer({
      filename,
      mimetype: imageMimeFromExt(ext),
      buffer: finalBuffer,
    });

    ctx.log(`${LOG_PREFIX} 图片保存完成, size=${finalBuffer.length}, fileId=${fileRecord.id}`);

    return {
      fileId: fileRecord.id,
      filename: fileRecord.filename,
      size: finalBuffer.length,
    };
  });

/**
 * 获取任务列表
 */
const listTasks = (options?: { status?: TaskStatus; type?: TaskType; skip?: number; take?: number }) =>
  AuthContext.pipe(Effect.flatMap((auth) => TaskService.listTasks(auth.user.id, options)));

/**
 * 获取任务详情
 */
const getTaskDetail = (taskId: number) => TaskService.getTask(taskId);

/**
 * 获取资源列表
 */
const listResources = (options?: { type?: string; status?: string; skip?: number; take?: number }) =>
  AuthContext.pipe(Effect.flatMap((auth) => ResourceService.listResources(auth.user.id, options)));

/**
 * 获取可用的 AI 图片生成服务商列表
 */
const getAvailableProviders = () =>
  Effect.map(AppConfigService, (appConfig) =>
    AI_IMAGE_PROVIDERS.filter((provider) => appConfig.aiImage?.[PROVIDER_KEY_MAP[provider]]).map((provider) => ({
      value: provider,
      label: PROVIDER_LABELS[provider],
    })),
  );

/**
 * 任务和资源 API
 */
export const taskApi = {
  generateAIImage,
  selectAndDownloadImage,
  listTasks,
  getTaskDetail,
  listResources,
  getAvailableProviders,
};
