import { useEffect, useState } from 'react'

/** Blob ownership follows the mounted preview, including StrictMode cleanup. */
export function useObjectUrl(bytes: Uint8Array, contentType?: string, enabled = true): string | null {
  const [value, setValue] = useState<{ bytes: Uint8Array; url: string } | null>(null)
  useEffect(() => {
    if (!enabled) { setValue(null); return }
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: contentType ?? 'application/octet-stream' }))
    setValue({ bytes, url })
    return () => URL.revokeObjectURL(url)
  }, [bytes, contentType, enabled])
  return enabled && value?.bytes === bytes ? value.url : null
}
