declare module "qrcode" {
  export interface QRCodeToDataURLOptions {
    width?: number;
    margin?: number;
  }
  const QRCode: {
    toDataURL(text: string, options?: QRCodeToDataURLOptions): Promise<string>;
  };
  export default QRCode;
}

declare module "sidecar_sdk" {
  export interface SidecarResponseInit {
    contentType?: string;
    status?: number;
    headers?: Record<string, string>;
  }
  export class Response {
    body: string | Uint8Array;
    contentType: string;
    status: number;
    headers?: Record<string, string>;
    constructor(body: string | Uint8Array, init?: SidecarResponseInit);
  }
  export class SidecarApp {
    page(
      path: string,
      handler: () => Response | string | Promise<Response | string>,
    ): void;
    api(
      path: string,
      handler: (data: Record<string, unknown>) => unknown | Promise<unknown>,
      method?: string,
    ): void;
    run(): Promise<unknown>;
    close(): Promise<void>;
  }
}
