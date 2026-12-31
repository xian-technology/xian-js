import { TransportError } from "./errors.js";
import { nativeSubscription } from "./event-filters.js";
import type {
  WatchSubscription,
  XianBlockMessage,
  XianContractEventMessage,
  XianStateChangeMessage,
  XianStateChangeV2Message,
  XianWatchEventFilter,
  XianWatchOptions,
  XianWatchStateV2Options,
  XianWebSocketFactory,
  XianWebSocketLike
} from "./types.js";

interface WatchApiOptions {
  rpcUrl?: string;
  dashboardUrl?: string;
  webSocketFactory?: XianWebSocketFactory;
}

interface ManagedSubscriptionOptions<TMessage> {
  url: string;
  webSocketFactory: XianWebSocketFactory;
  subscribeMessage?: Record<string, unknown>;
  decode?(message: unknown): unknown[];
  shouldHandle(message: unknown): message is TMessage;
  onMessage(message: TMessage): void | Promise<void>;
  onError?(error: Error): void;
}

function ensureWebSocketFactory(factory?: XianWebSocketFactory): XianWebSocketFactory {
  if (factory) {
    return factory;
  }
  if (typeof WebSocket === "function") {
    return (url: string) => new WebSocket(url);
  }
  throw new TransportError("global WebSocket is not available");
}

async function coerceSocketMessage(data: unknown): Promise<string> {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (data instanceof Uint8Array) {
    return new TextDecoder().decode(data);
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return await data.text();
  }
  throw new TransportError("unsupported websocket message payload");
}

class ManagedSubscription<TMessage> implements WatchSubscription {
  private socket: XianWebSocketLike | null = null;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: ManagedSubscriptionOptions<TMessage>) {
    this.connect();
  }

  private async reportError(error: unknown): Promise<void> {
    try {
      await this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // An error handler must not break reconnects or cause an unhandled rejection.
    }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      try {
        this.connect();
      } catch (error) {
        void this.reportError(error);
        this.scheduleReconnect();
      }
    }, 500);
  }

  private connect(): void {
    const socket = this.options.webSocketFactory(this.options.url);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket || !this.options.subscribeMessage) return;
      try {
        socket.send(JSON.stringify(this.options.subscribeMessage));
      } catch (error) {
        if (this.socket !== socket) return;
        this.socket = null;
        try {
          socket.close();
        } catch {
          // The failed transport may already be gone.
        }
        void this.reportError(error);
        this.scheduleReconnect();
      }
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = null;
      this.scheduleReconnect();
    };
    socket.onmessage = (event) => {
      this.handleMessage(socket, event.data).catch((error: unknown) => {
        if (this.socket === socket) void this.reportError(error);
      });
    };
  }

  private async handleMessage(socket: XianWebSocketLike, rawData: unknown): Promise<void> {
    const text = await coerceSocketMessage(rawData);
    if (this.socket !== socket) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `watch subscription received non-JSON payload: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (this.options.subscribeMessage && isRecord(parsed) && parsed.status === "error" && typeof parsed.message === "string") {
      throw new TransportError(parsed.message);
    }
    for (const message of this.options.decode?.(parsed) ?? [parsed]) {
      if (this.socket !== socket) return;
      if (this.options.shouldHandle(message)) await this.options.onMessage(message);
    }
  }

  async unsubscribe(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "unsubscribed");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBlockMessage(value: unknown): value is XianBlockMessage {
  return isRecord(value) && value.type === "new_block";
}

function isStateChangeMessage(value: unknown): value is XianStateChangeMessage {
  return isRecord(value) && value.type === "state_change" && typeof value.key === "string";
}

function isStateChangeV2Message(value: unknown): value is XianStateChangeV2Message {
  return isRecord(value) && value.type === "state_change_v2" && typeof value.key === "string" && "value" in value;
}

function isContractEventMessage(value: unknown): value is XianContractEventMessage {
  return (
    isRecord(value) &&
    value.type === "contract_event" &&
    typeof value.contract === "string" &&
    typeof value.event === "string"
  );
}

export class WatchApi {
  constructor(private readonly options: WatchApiOptions) {}

  private socketUrl(native: boolean): string {
    const base = native ? this.options.rpcUrl : this.options.dashboardUrl;
    if (!base) {
      throw new TransportError((native ? "rpcUrl" : "dashboardUrl") + " is required for websocket subscriptions");
    }
    const url = new URL(base);
    url.pathname = url.pathname.replace(/\/+$/, "") + (native ? "/websocket" : "/ws");
    url.hash = "";
    if (url.protocol === "http:") {
      url.protocol = "ws:";
    } else if (url.protocol === "https:") {
      url.protocol = "wss:";
    }
    return url.toString();
  }

  private subscribe<T>(
    options: Omit<ManagedSubscriptionOptions<T>, "url" | "webSocketFactory">,
    native = false
  ): WatchSubscription {
    return new ManagedSubscription({
      url: this.socketUrl(native),
      webSocketFactory: ensureWebSocketFactory(this.options.webSocketFactory),
      ...options
    });
  }

  blocks(
    listener: (message: XianBlockMessage) => void | Promise<void>,
    options?: XianWatchOptions
  ): WatchSubscription {
    return this.subscribe({
      shouldHandle: isBlockMessage,
      onMessage: listener,
      onError: options?.onError
    });
  }

  state(
    key: string,
    listener: (message: XianStateChangeMessage) => void | Promise<void>,
    options?: XianWatchOptions
  ): WatchSubscription {
    return this.subscribe({
      subscribeMessage: {
        action: "subscribe",
        type: "state",
        key
      },
      shouldHandle: isStateChangeMessage,
      onMessage: listener,
      onError: options?.onError
    });
  }

  stateV2(
    key: string,
    listener: (message: XianStateChangeV2Message) => void | Promise<void>,
    options?: XianWatchStateV2Options
  ): WatchSubscription {
    return this.subscribe({
      subscribeMessage: { action: "subscribe", type: "state_v2", key, match: options?.match ?? "exact" },
      shouldHandle: isStateChangeV2Message,
      onMessage: listener,
      onError: options?.onError
    });
  }

  events(
    filter: XianWatchEventFilter,
    listener: (message: XianContractEventMessage) => void | Promise<void>,
    options?: XianWatchOptions
  ): WatchSubscription {
    if (filter.filters !== undefined || !this.options.dashboardUrl) {
      return this.subscribe({
        ...nativeSubscription(filter),
        shouldHandle: isContractEventMessage,
        onMessage: listener,
        onError: options?.onError
      }, true);
    }
    return this.subscribe({
      subscribeMessage: {
        action: "subscribe",
        type: "event",
        contract: filter.contract,
        ...(filter.event ? { event: filter.event } : {})
      },
      shouldHandle: isContractEventMessage,
      onMessage: listener,
      onError: options?.onError
    });
  }
}
