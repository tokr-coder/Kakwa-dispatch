self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return
  event.respondWith(fetch(event.request).catch(() => caches.match(event.request)))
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
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    const open = clients.find((client) => 'focus' in client)
    if (open) return open.focus()
    return self.clients.openWindow('./')
  }))
})
