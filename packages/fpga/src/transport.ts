/*
 * Minimal 64-byte HID packet transport abstraction so CMSIS-DAP v1, iCELink
 * SPI flash, ECP5 SRAM programming, and JTAGG logic-analyzer readout run
 * identically in standalone browser WebHID and deterministic Node unit tests.
 */

export const ICELINK_VID = 0x1d50;
export const ICELINK_PID = 0x602b;
export const DAPLINK_VID = 0x0d28;
export const DAPLINK_PID = 0x0204;

export const DEFAULT_WEBHID_FILTERS: readonly { vendorId: number; productId?: number }[] = [
  { vendorId: ICELINK_VID, productId: ICELINK_PID },
  { vendorId: DAPLINK_VID, productId: DAPLINK_PID },
];

export interface HidTransport {
  readonly packetSize: number;
  readonly productName?: string;
  readonly vendorId?: number;
  readonly productId?: number;
  xfer(tx: Uint8Array, timeoutMs?: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

/**Minimal structural WebHID types so DOM lib without @types/w3c-web-hid compiles cleanly.*/
export interface BrowserHidInputReportEvent {
  readonly reportId: number;
  readonly data: DataView;
}

export interface BrowserHidDevice {
  readonly opened: boolean;
  readonly vendorId: number;
  readonly productId: number;
  readonly productName: string;
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: BufferSource): Promise<void>;
  addEventListener(type: 'inputreport', listener: (ev: BrowserHidInputReportEvent) => void): void;
  removeEventListener(
    type: 'inputreport',
    listener: (ev: BrowserHidInputReportEvent) => void,
  ): void;
}

export interface BrowserHidNavigator {
  requestDevice(options: {
    filters: readonly { vendorId?: number; productId?: number }[];
  }): Promise<BrowserHidDevice[]>;
  getDevices(): Promise<BrowserHidDevice[]>;
}

export function getBrowserHid(): BrowserHidNavigator | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as unknown as { hid?: BrowserHidNavigator };
  return nav.hid ?? null;
}

export class WebHidTransport implements HidTransport {
  readonly packetSize: number;
  private queue: Uint8Array[] = [];
  private waiters: {
    resolve: (pkt: Uint8Array) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];
  private readonly onReport: (ev: BrowserHidInputReportEvent) => void;

  constructor(
    private readonly dev: BrowserHidDevice,
    packetSize = 64,
  ) {
    this.packetSize = packetSize;
    this.onReport = (ev: BrowserHidInputReportEvent) => {
      const bytes = new Uint8Array(
        ev.data.buffer.slice(ev.data.byteOffset, ev.data.byteOffset + ev.data.byteLength),
      );
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(bytes);
      } else {
        this.queue.push(bytes);
      }
    };
    this.dev.addEventListener('inputreport', this.onReport);
  }

  get productName(): string {
    return this.dev.productName || 'CMSIS-DAP Probe';
  }

  get vendorId(): number {
    return this.dev.vendorId;
  }

  get productId(): number {
    return this.dev.productId;
  }

  static async request(
    filters: readonly { vendorId?: number; productId?: number }[] = DEFAULT_WEBHID_FILTERS,
  ): Promise<WebHidTransport> {
    const hid = getBrowserHid();
    if (!hid) {
      throw new Error(
        'WebHID is unavailable in this browser (use Chrome or Edge over HTTPS/localhost or file://)',
      );
    }
    const devices = await hid.requestDevice({ filters });
    const dev = devices[0];
    if (!dev) {
      throw new Error('No FPGA USB probe selected');
    }
    if (!dev.opened) {
      await dev.open();
    }
    return new WebHidTransport(dev, 64);
  }

  async xfer(tx: Uint8Array, timeoutMs = 4000): Promise<Uint8Array> {
    const frame = new Uint8Array(this.packetSize);
    frame.set(tx.subarray(0, Math.min(tx.length, this.packetSize)));
    this.queue.length = 0;

    const replyPromise = new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`WebHID response timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });

    await this.dev.sendReport(0, frame);
    if (this.queue.length > 0) {
      const immediate = this.queue.shift()!;
      const w = this.waiters.pop();
      if (w) clearTimeout(w.timer);
      return immediate;
    }
    return replyPromise;
  }

  async close(): Promise<void> {
    this.dev.removeEventListener('inputreport', this.onReport);
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('WebHID transport closed'));
    }
    if (this.dev.opened) {
      await this.dev.close();
    }
  }
}
