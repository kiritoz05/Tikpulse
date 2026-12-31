const fs=require('node:fs');
const path=require('node:path');
const env=path.join(__dirname,'.env');
if(fs.existsSync(env)) {
 console.error('Ya existe .env. Se conserva la configuración actual.');
 process.exit(1);
}
const key=require('node:crypto').randomBytes(24).toString('base64url');
const hash=require('./access').hash(key);
fs.writeFileSync(env,'PANEL_HASH='+hash+'\n',{flag:'wx',mode:0o600});
console.log('Guarda esta clave en tu gestor de contraseñas. Se muestra una vez.\n'+key);
console.log('Para el alojamiento privado usa PANEL_HASH='+hash);
