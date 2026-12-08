self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return
  // A reload on a phone asks for some files as only-if-cached. Fetching those
  // from here rejects, and an empty cache then answers the page with nothing,
  // so the operator shell stays blank. Let the browser load the page itself.
  if (event.request.mode === 'navigate') return
  if (event.request.cache === 'only-if-cached' && event.request.mode !== 'same-origin') return
  event.respondWith(fetch(event.request).then((response) => {
    if (response) return response
    return new Response('', { status: 504, statusText: 'Offline' })
  }).catch(() => new Response('', { status: 504, statusText: 'Offline' })))
})

self.addEventListener('push', (event) => {
  let data = { title: 'Kakwa dispatch', body: '' }
  if (event.data) {
    try {
      data = event.data.json()
    } catch {
      data = { title: 'Kakwa dispatch', body: event.data.text() }
    }
  }
  event.waitUntil(self.registration.showNotification(data.title || 'Kakwa dispatch', {
    body: data.body || '',
    icon: './icon.svg',
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    data: { url: data.url || './#/operator' },
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const notice = event.notification.body || ''
  const targetUrl = new URL('./#/operator', self.registration.scope)
  targetUrl.hash = notice ? `#/operator?notice=${encodeURIComponent(notice)}` : '#/operator'
  const target = targetUrl.href
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
    const open = clients.find((client) => client.url.startsWith(self.registration.scope))
    if (open) {
      if ('navigate' in open) await open.navigate(target).catch(() => {})
      return open.focus()
    }
    return self.clients.openWindow(target)
  }))
})
