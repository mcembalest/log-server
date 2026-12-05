// Attachments from the composer. Images: each is shrunk to at most 2048px on its longest side and re-encoded on a canvas,
// which drops its EXIF (a phone photo's location with it) and turns it upright, then uploaded to the server's media
// folder (POST /api/upload, see media.mjs). Any other file goes up as it is (log reads it by path). What the browser can't decode (HEIC on a desktop browser) goes up as is,
// and the server converts it.

const MAX_SIDE = 2048
// The model takes up to about 5 MB of base64 per image; past this, a PNG is redone as JPEG.
const MAX_BYTES = 3_000_000

const decode = async (file: File): Promise<ImageBitmap | HTMLImageElement> => {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" })
  } catch {
    const url = URL.createObjectURL(file)
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      return img
    } finally {
      URL.revokeObjectURL(url)
    }
  }
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality))

// The bytes to upload and their type.
export async function prepare(file: File): Promise<Blob> {
  // An animated GIF would lose its frames on a canvas; it has no EXIF to strip.
  if (file.type === "image/gif" && file.size <= MAX_BYTES) return file
  let img: ImageBitmap | HTMLImageElement
  try {
    img = await decode(file)
  } catch {
    return file
  }
  const w = img.width
  const h = img.height
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h))
  const canvas = document.createElement("canvas")
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height)
  if ("close" in img) img.close()
  // A PNG (a screenshot, say) stays sharp and keeps its transparency, unless that makes it too big.
  let blob = file.type === "image/png" ? await encode(canvas, "image/png") : null
  if (!blob || blob.size > MAX_BYTES) blob = await encode(canvas, "image/jpeg", 0.85)
  canvas.width = canvas.height = 0 // iOS keeps canvas memory until it is shrunk
  return blob ?? file
}

// An image the model sees (shrunk, then sent as image content); anything else attached is a file log reads by its path.
export const isImage = (file: File) =>
  (file.type.startsWith("image/") && file.type !== "image/svg+xml") || /\.(heic|heif)$/i.test(file.name)
// The same, for a /media URL already uploaded (what the server keeps as an image).
export const isImageUrl = (src: string) => /\.(jpe?g|png|gif|webp)$/i.test(src)
// A /media file's name as the user gave it, without the <timestamp>-<rand>- the server prefixes.
export const displayName = (src: string) => {
  const name = src.split("/").pop() ?? src
  try {
    return decodeURIComponent(name).replace(/^\d+-[a-z0-9]{4}-/, "")
  } catch {
    return name
  }
}
export const formatSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 **2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`

// The server's cap on a file (media.mjs); an image is shrunk well below its own.
export const MAX_FILE = 512 * 1024 * 1024

// Uploads one attachment; answers its /media URL. A file reports progress (0–1) as it goes up; it is sent as it is.
export async function upload(file: File, onProgress?: (p: number) => void): Promise<string> {
  if (!isImage(file)) {
    if (file.size > MAX_FILE) throw new Error(`${formatSize(file.size)} is over the ${formatSize(MAX_FILE)} limit`)
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open("POST", "/api/upload")
      xhr.setRequestHeader("content-type", file.type || "application/octet-stream")
      xhr.setRequestHeader("x-name", encodeURIComponent(file.name || "file"))
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(JSON.parse(xhr.responseText).url)
        else reject(new Error(xhr.responseText || `upload failed (${xhr.status})`))
      }
      xhr.onerror = () => reject(new Error("upload failed (network)"))
      xhr.send(file)
    })
  }
  const blob = await prepare(file)
  const type = blob.type || (/\.hei[cf]$/i.test(file.name) ? "image/heic" : "image/jpeg")
  const res = await fetch("/api/upload", {
    method: "POST",
    body: blob,
    headers: { "content-type": type, "x-name": encodeURIComponent(file.name || "image") },
  })
  if (!res.ok) throw new Error((await res.text()) || `upload failed (${res.status})`)
  return (await res.json()).url
}

// The files among what's picked, pasted or dropped: any kind.
export const pickedFiles = (list: FileList | DataTransferItemList | null | undefined): File[] => {
  const out: File[] = []
  for (const item of Array.from<File | DataTransferItem>(list ?? [])) {
    const file = item instanceof File ? item : item.kind === "file" ? item.getAsFile() : null
    if (file) out.push(file)
  }
  return out
}
