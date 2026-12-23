/**
 * Lee la MAC de un pantallazo o una foto. Todo pasa en este navegador: el lector
 * (public/ocr) se sirve desde Omnisync y la imagen no sale a ningún otro sitio.
 */

/** Imagen reducida a JPG para guardarla con el kit (sin prefijo data:). */
export async function shrinkImage(file: File, max = 1600): Promise<string> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  const g = c.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85).split(",")[1];
}

/** Letras que el lector confunde con números o letras de la A a la F. */
const FIX: Record<string, string> = { O: "0", Q: "0", I: "1", L: "1", "|": "1", Z: "2", S: "5", G: "6", T: "7" };

/** MACs que aparecen en un texto, en el orden en que salen. */
export function findMacs(raw: string): string[] {
  // Errores típicos: comilla en vez de dos puntos, y un cero leído doble ("FO0:")
  const text = raw.toUpperCase().replace(/['’‘"`]/g, ":").replace(/([0-9A-F])O0(?=\s?[:;.\-–])/g, "$10").replace(/([:;.\-–]\s?[0-9A-F])O0(?![0-9A-Z])/g, "$10");
  const out: string[] = [];
  const add = (m: string) => {
    const hex = m.replace(/[\s:;.,\-–]/g, "").replace(/[OQIL|ZSGT]/g, (c) => FIX[c]);
    if (!/^[0-9A-F]{12}$/.test(hex) || /^(.)\1{11}$/.test(hex)) return;
    const mac = hex.replace(/(..)(?!$)/g, "$1:");
    if (!out.includes(mac)) out.push(mac);
  };
  const ch = "[0-9A-FOQILZSGT|]";
  // 48:A9:8A:12:4F:2A · 48-A9-… · 48A9.8A12.4F2A, y pegada como en las etiquetas
  for (const m of text.matchAll(new RegExp(`(?<![0-9A-Z])${ch}{2}(?:\\s?[:;.\\-–]\\s?${ch}{2}){5}(?![0-9A-Z])`, "g"))) add(m[0]);
  for (const m of text.matchAll(/(?<![0-9A-Z])[0-9A-F]{4}\.[0-9A-F]{4}\.[0-9A-F]{4}(?![0-9A-Z])/g)) add(m[0]);
  for (const m of text.matchAll(/(?<![0-9A-Z:.-])[0-9A-F]{12}(?![0-9A-Z:.-])/g)) if (/[0-9]/.test(m[0])) add(m[0]);
  return out;
}

/** Copia ampliada y en grises: el lector necesita letra de unos 30 px de alto. */
async function forOcr(file: File): Promise<HTMLCanvasElement> {
  const bmp = await createImageBitmap(file);
  const long = Math.max(bmp.width, bmp.height);
  const k = Math.max(0.2, Math.min(4, 2800 / long));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.filter = "grayscale(1)";
  g.drawImage(bmp, 0, 0, c.width, c.height);
  return c;
}

export async function readMacs(file: File): Promise<string[]> {
  const { createWorker, PSM } = await import("tesseract.js");
  const base = `${window.location.origin}/ocr`;
  const worker = await createWorker("eng", 1, { workerPath: `${base}/worker.min.js`, corePath: base, langPath: base, workerBlobURL: false });
  try {
    const img = await forOcr(file);
    // Bloque de texto (pantallazo) y, si no sale nada, texto suelto (foto de la etiqueta)
    for (const mode of [PSM.SINGLE_BLOCK, PSM.SPARSE_TEXT]) {
      await worker.setParameters({ tessedit_pageseg_mode: mode });
      const macs = findMacs((await worker.recognize(img)).data.text);
      if (macs.length) return macs;
    }
    return [];
  } finally {
    await worker.terminate();
  }
}
