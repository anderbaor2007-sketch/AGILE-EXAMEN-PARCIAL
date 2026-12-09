self.addEventListener('push', (e) => {
  const d = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(d.titulo || 'Castillo · Egresos', {
    body: d.cuerpo || '',
    icon: '/logo-icono.png',
    badge: '/logo-icono.png',
    tag: d.tag,
    requireInteraction: true,
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ventanas) => {
    const abierta = ventanas.find((v) => 'focus' in v);
    return abierta ? abierta.focus() : clients.openWindow(e.notification.data.url);
  }));
});
