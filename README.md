# TikShank 2.0

## Instalar en Windows

1. Instala Node.js 24 y extrae el ZIP en una carpeta nueva. Abre una terminal en esa carpeta.
2. Ejecuta `npm ci` y después `npm run configurar`. Guarda la clave que se muestra una sola vez. Se crea un archivo privado .env con el hash scrypt.
3. Ejecuta `npm start` y abre http://127.0.0.1:3000. Si omites la configuración y no hay credenciales, el acceso local queda sin clave y limitado a la propia PC.
4. En Voz activa el audio y prueba un mensaje. En Batalla conecta tu LIVE para recibir el marcador oficial disponible. En Comparar salas escribe los usuarios en el orden de los equipos. Para terminar pulsa Volver al LIVE antes de salir.

## Migración y publicación

Conserva una copia de la versión anterior, data y public/sounds. Usa una carpeta limpia. El panel pasó de public/index.html a panel.html en la raíz. No subas .env, data, claves ni node_modules a GitHub. Requiere un servidor Node con Socket.IO, no funciona solo con GitHub Pages.

En el alojamiento configura PANEL_HASH con el valor generado y ALLOWED_ORIGIN con el origen HTTPS exacto sin barra final. Por ejemplo, https://panel.ejemplo.com. Si tienes PANEL_SECRET, puedes usarlo en lugar de PANEL_HASH con al menos 16 caracteres. PANEL_HASH tiene prioridad. No pongas la clave de acceso en el campo de hash. Configura el proveedor para terminar TLS, redirigir HTTP a HTTPS, permitir WebSocket seguro y restringir el puerto interno. Usa un único proceso. El servidor Node por sí solo usa HTTP. Configura EULER_API_KEY, FISH_API_KEY y ELEVENLABS_API_KEY solo en el servidor según los servicios que utilices.

La sesión dura ocho horas o hasta reiniciar el proceso. Cerrar sesión revoca los controles. El overlay funciona con un enlace de lectura independiente. Guárdalo en privado. Para cambiar de sala desconecta el LIVE, regenera el token, actualiza OBS y reconecta. Los enlaces anteriores pueden seguir recibiendo eventos de su sala mientras esté activa.

El historial y las copias locales no están cifrados. Usa un volumen privado persistente para DATA_DIR. Al guardar, la versión anterior queda en earnings-history.json.bak. Para restaurar, detén el servidor, guarda aparte el JSON actual y copia el .bak como earnings-history.json. Mantén respaldos externos. El límite por IP puede compartirse detrás de un proxy.

## Pruebas

En una copia aislada con PANEL_SECRET de prueba y sin PANEL_HASH ni ALLOWED_ORIGIN, inicia el servidor y ejecuta en otra terminal `node -r dotenv/config smoke.js`. Para simular regalos sin TikTok inicia con `node -r ./simulate.cjs server.js` en vez de npm start y usa tester1, tester2, tester3 y tester4. No uses el simulador en producción.

Se probaron las 11 secciones a 390 y 1280 px, una cola de tres mensajes con audio de prueba, ocho comparaciones con regalos simulados, cierre de sesión, reinicio de puntos y permisos HTTP y Socket.IO. La comparación suma monedas de regalos. Los guantes, multiplicadores y reglas oficiales de TikTok no se reproducen en esta suma. Verifica por separado el directo real, OBS, las voces externas, el certificado TLS y el rendimiento durante un directo largo.

El CSS está compilado. Para regenerarlo usa npx tailwindcss@3.4.17 -i base.css -o public/vendor/base.css --minify.
