const assert=require('node:assert/strict');
(async()=>{
 const base='http://127.0.0.1:'+(process.env.PORT||3000);
 const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:process.env.PANEL_SECRET})});
 assert.equal(login.status,204);
 const headers={cookie:login.headers.get('set-cookie').split(';')[0]};
 for(const [path,options,status] of [
 ['api/health',{},200],['api/earnings/history',{},401],['api/earnings/history',{headers},200],
 ['api/tts/speak',{method:'POST'},401],['api/sounds/upload',{method:'POST'},401],
 ['api/sounds/upload',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({filename:'prueba.wav',dataBase64:'YWJj'})},400],
 ['overlay',{},200],['barras-nivel',{},200],['vendor/base.css',{},200]
 ]) assert.equal((await fetch(base+'/'+path,options)).status,status,path);
 assert.equal((await fetch(base+'/api/logout',{method:'POST',headers})).status,204);
 assert.equal((await fetch(base+'/api/config',{headers})).status,401);
 console.log('12 controles HTTP correctos');
})();
