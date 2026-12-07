import QRCode from "qrcode";

export async function renderQrDataUrl(qr: string): Promise<string> {
  return await QRCode.toDataURL(qr, { width: 260, margin: 2 });
}
