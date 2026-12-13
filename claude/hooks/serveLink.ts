// 服务定位与唤醒的唯一实现。
//
// 真源就是本文件。`claude/hooks/serveLink.ts` 是它的逐字副本（claude 的 mod
// 沙箱禁止动态 import，只能静态引用同目录源码），`src/serveLink.test.ts` 有
// 一条断言看守两者一致。
//
// 三个宿主（dsh / omp / claude）原先各有一份「找出常驻服务的端口、探测健康、
// 唤醒它、发请求」的代码，写法相同、语义已经漂移。这里把它收成一份，宿主只
// 提供传输 adapter：怎么拿到端口、怎么发请求、怎么拉起服务，各自不同；而
// 「按什么顺序试、什么时候放弃、什么时候判定为用户取消」是同一套规则。
//
// 两家两级的宿主与一家三级的宿主之间的差别，收窄成一个事实：transport 上
// 有没有 `runKernel`。提供了就走「http -> kernel -> wake -> http」，没提供就
// 走「http -> wake -> http」。这不是两套策略，而是同一段流程里多一个可选的
// 环节，所以既不需要按宿主分叉，也不需要再加一个「策略」参数。
//
// 本模块只用数据与函数，不 import 任何 node 内置模块、不读文件、不碰网络。
// 这样它既能被 dsh 与 omp 运行期动态加载构建产物，也能被 claude 静态引用副本。
export const SEARCH_TIMEOUT_MS = 240_000;

/** 一次搜索请求的形状。三家的参数名不同，由 adapter 自己映射。 */
export interface ServeRequest {
  query: string;
  engine?: string;
  maxResults?: number;
  /** 单次请求的墙钟上限。 */
  timeoutMs: number;
  /** 整轮运行的墙钟上限；服务端据此在超时前收尾。 */
  deadlineMs?: number;
}

/**
 * 宿主提供的传输能力。三个方法各自负责一件具体的事，不含任何重试策略：
 * 重试顺序由本模块决定，adapter 只回答「这一次成没成」。
 */
export interface ServeTransport {
  /** 一次 HTTP 探测，返回是否可用。 */
  health(): Promise<boolean>;
  /** 一次搜索请求；失败时返回 undefined（取消必须上抛，见 isAbortLike）。 */
  request(payload: ServeRequest, signal?: AbortSignal): Promise<unknown>;
  /**
   * 把服务拉起来；返回是否成功唤醒。
   *
   * **故意不收 `signal`。** 唤醒要起进程、轮询健康，取消在它内部并没有一个
   * 统一的收口点（adapter 自己用闭包捕获 signal 更自然，也各有各的等待方式）。
   * 这里的契约是：唤醒过程中的取消由 `locateAndRequest` 在 `await wake()`
   * 返回后立刻复检承接，且那处复检在 `if (woke)` 之外，唤醒报失败也不会跳过。
   * 所以取消了照样会被抛成取消，不会被降级成「服务不可达」。
   */
  wake(): Promise<boolean>;
  /**
   * 可选：直接跑 kernel 子进程。
   *
   * claude 的 mod 沙箱没有 `process`，但宿主注入了 `$.process.run`，所以它能
   * 提供这一环，走三级兜底；dsh 与 omp 的服务本身就是入口，不需要绕过它，
   * 所以不提供。**这个接口的存在与否就是三家唯一的策略差异。**
   */
  runKernel?(payload: ServeRequest, signal?: AbortSignal): Promise<unknown>;
}

/**
 * 判断一个错误是否来自「调用方主动取消」，而不是连不上或内部超时。
 *
 * 注意宿主信号与内部超时会被 `AbortSignal.any` 合并，单看错误名分不开两者。
 * 所以先看宿主 signal 是否真被 abort：只有它 aborted 才算取消。没 abort 却
 * 拿到 TimeoutError，说明是本模块自己的 `timeoutMs` 到点，那是真正的故障，
 * 必须继续走「不可达」路径，而不是伪装成用户取消。
 *
 * 这个判据三家曾经各写一份，其中 claude 那份一度漏掉，导致用户取消被当成
 * 故障、继续跑了一遍搜索。
 */
export function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  // 宿主没 abort 时，只有纯 AbortError 才算取消（例如请求被上层直接中止）。
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'AbortError';
}

/** 取消是用户意图，不是基础设施故障。 */
function cancelled(): Error {
  return new Error('searchfuse search cancelled');
}

/**
 * 每次 await 之后都复检一次取消。
 *
 * 这是 dsh/index.ts 那条注释记下的 bug 的修法：取消复检若被包在
 * `if (woke)` 之类分支里，唤醒期间用户取消、且唤醒恰好报失败时，复检会被
 * 跳过，最终落到一句「服务不可达」——把用户主动取消伪装成故障。
 * 所以复检必须贴在每一个等待点上，而不是只在入口看一次。
 */
function assertLive(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw cancelled();
}

/**
 * 定位并取一次结果：http → [可选的 kernel] → wake → 再试 http。
 *
 * 全部失败时返回 undefined，由宿主给出「暂时不可用」；取消则抛出，让取消
 * 一路传上去，不被降级成一次故障排查。
 */
export async function locateAndRequest(
  transport: ServeTransport,
  payload: ServeRequest,
  signal?: AbortSignal,
): Promise<unknown> {
  // 入口就取消：一次探测、一次唤醒都不做。
  assertLive(signal);

  // 第一级：健康探测。它只回答「服务现在通不通」，不抛错。
  //
  // 探测不通时**不**发业务请求：`runtime.json` 可能残留、端口可能已被别的
  // 程序接手，盲发请求等于把 token 送出去。这也是三宿主现有的行为——先定位
  // 再请求，定位失败就不请求。
  if (await transport.health()) {
    assertLive(signal);
    const fromHttp = await transport.request(payload, signal);
    assertLive(signal);
    if (fromHttp !== undefined) return fromHttp;
  }
  assertLive(signal);

  // 第二级：只有提供了 runKernel 的宿主才走。它绕过服务，代价是多一次进程
  // 启动，收益是「服务不在时也能答上」，所以排在唤醒之前：唤醒要等到服务
  // 就绪（几百毫秒到十几秒），而子进程立刻就有结果。
  if (transport.runKernel !== undefined) {
    const fromKernel = await transport.runKernel(payload, signal);
    assertLive(signal);
    if (fromKernel !== undefined) return fromKernel;
  }

  // 第三级：把服务拉起来，再走一次 http。
  const woke = await transport.wake();
  // 唤醒失败也要复检：等待期间用户取消时 wake 往往返回 false，把复检包进
  // `if (woke)` 就会漏掉这次取消，最终落到一句「服务不可达」——把取消伪装
  // 成故障。这一条是 dsh 侧事故注释记下的坑。
  assertLive(signal);
  if (woke) {
    const afterWake = await transport.request(payload, signal);
    assertLive(signal);
    if (afterWake !== undefined) return afterWake;
  }

  return undefined;
}
