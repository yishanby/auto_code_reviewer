import type { Platform } from './model'

export function repositorySlug(platform: Platform, input: string) {
  const text = input.trim().replace(/\/+$/, '')
  if (platform === 'local') return text
  try {
    let slug = text
    if (text.includes('://')) {
      const url = new URL(text)
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return ''
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (platform === 'github') {
        if (url.hostname !== 'github.com') return ''
        slug = parts.slice(0, 2).join('/').replace(/\.git$/i, '')
      } else {
        const legacy = /^([a-z0-9_-]+)\.visualstudio\.com$/i.exec(url.hostname)
        if (legacy) {
          if (parts[0]?.toLowerCase() === 'defaultcollection' && parts[2]?.toLowerCase() === '_git') parts.shift()
          parts.unshift(legacy[1])
        } else if (url.hostname !== 'dev.azure.com') return ''
        if (parts[2]?.toLowerCase() !== '_git' || !parts[3]) return ''
        slug = [parts[0], parts[1], parts[3]].join('/')
      }
    } else if (platform === 'azure') slug = decodeURIComponent(text)
    if (slug.length > 240) return ''
    const parts = slug.split('/')
    if (!/^[\w-]+$/.test(parts[0])) return ''
    if (platform === 'github') return parts.length === 2 && /^[\w.-]+$/.test(parts[1]) && !/^\.+$/.test(parts[1]) ? slug : ''
    return parts.length === 3 && parts.every(part => part === part.trim() && /^[\p{L}\p{N}_.() -]+$/u.test(part) && !/^\.+$/.test(part)) ? slug : ''
  } catch { return '' }
}
