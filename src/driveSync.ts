const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata'

export type DriveTokenResponse = {
  access_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

export function ensureGoogleScript(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  return new Promise((resolve,reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-google-identity]')
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once:true })
      existing.addEventListener('error', () => reject(new Error('Google Identity Services failed to load')), { once:true })
      return
    }
    const script = document.createElement('script')
    script.dataset.googleIdentity = 'true'
    script.src = 'https://accounts.google.com/gsi/client'
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Google Identity Services failed to load'))
    document.head.appendChild(script)
  })
}

async function driveRequest(token:string, url:string, options:RequestInit={}) {
  const response = await fetch(url,{
    ...options,
    headers:{
      Authorization:`Bearer ${token}`,
      ...(options.headers || {}),
    },
  })
  if (!response.ok) throw new Error(`Google Drive request failed (${response.status})`)
  return response
}

export async function findAppDataFile(token:string) {
  const params = new URLSearchParams({
    spaces:'appDataFolder',
    q:"name='rental-audit-data.json'",
    fields:'files(id,name,modifiedTime)',
  })
  const response = await driveRequest(token,`https://www.googleapis.com/drive/v3/files?${params}`)
  const result = await response.json() as { files?: Array<{id:string; name:string; modifiedTime:string}> }
  return result.files?.[0] || null
}

export async function createAppDataFile(token:string, contents:string) {
  const metadata = { name:'rental-audit-data.json', parents:['appDataFolder'] }
  const boundary = `rental-${Date.now()}`
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${contents}\r\n--${boundary}--`
  const response = await driveRequest(token,'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime',{
    method:'POST',
    headers:{ 'Content-Type':`multipart/related; boundary=${boundary}` },
    body,
  })
  return await response.json() as {id:string; modifiedTime:string}
}

export async function updateAppDataFile(token:string,fileId:string,contents:string) {
  const boundary = `rental-${Date.now()}`
  const metadata = { name:'rental-audit-data.json' }
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${contents}\r\n--${boundary}--`
  const response = await driveRequest(token,`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,name,modifiedTime`,{
    method:'PATCH',
    headers:{ 'Content-Type':`multipart/related; boundary=${boundary}` },
    body,
  })
  return await response.json() as {id:string; modifiedTime:string}
}

export async function readAppDataFile(token:string,fileId:string) {
  const response = await driveRequest(token,`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`)
  return await response.text()
}

export { DRIVE_SCOPE }
