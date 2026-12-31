const {randomBytes,scryptSync,scrypt,timingSafeEqual}=require('node:crypto');
const {promisify}=require('node:util');
const derive=promisify(scrypt);
const options={N:32768,r:8,p:3,maxmem:64*1024*1024};
const random=()=>randomBytes(32).toString('hex');
function hash(password){
  const salt=random();
  return salt+'.'+scryptSync(password,salt,32,options).toString('hex');
}
module.exports=function(app, origin){
  const remote=!!origin;
  const key=process.env.PANEL_SECRET?.trim();
  const stored=process.env.PANEL_HASH?.trim() || (key && hash(key));
  if(remote && (!stored || !/^https:\/\//.test(origin) || new URL(origin).origin!==origin || (!process.env.PANEL_HASH && key.length<16)))
    throw Error('Configura ALLOWED_ORIGIN con HTTPS sin barra final y una clave de 16 caracteres o más');
  if(stored && !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(stored)) throw Error('PANEL_HASH no válido');
  const sessions=new Map(), attempts=new Map();
  const lifetime=8*3600000;
  let busy=0;
  const sid=req=>/(?:^|; *)tp_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')?.[1];
  const valid=req=>!stored || sessions.get(sid(req))>Date.now();
  const cookie={sameSite:'strict',secure:remote,httpOnly:true,path:'/'};
  setInterval(()=>{
    for(const [id,end] of sessions) if(end<=Date.now()) sessions.delete(id);
    for(const [ip,v] of attempts) if(v.end<=Date.now()) attempts.delete(ip);
  },60000).unref();
  app.use((req,res,next)=>{
    if(remote) res.set('Strict-Transport-Security','max-age=31536000');
    if(!stored) return next();
    if(/^\/(?:index\.html)?$/i.test(req.path) && !valid(req))
      return res.set('Cache-Control','no-store').sendFile(require('path').join(__dirname,'login.html'));
    if(/^\/api\//i.test(req.path) && !['/api/login','/api/health'].includes(req.path) && !valid(req))
      return res.status(401).json({error:'Inicia sesión'});
    next();
  });
  app.post('/api/login',require('express').json({limit:'2kb'}),async(req,res)=>{
    if(!stored) return res.sendStatus(204);
    if(!req.is('application/json') || typeof req.body?.password!=='string') return res.sendStatus(400);
    const ip=req.ip, now=Date.now();
    const row=attempts.get(ip);
    const count=row && row.end>now ? row : {n:0,end:now+60000};
    if(count.n>=8 || busy>=2) return res.sendStatus(429);
    count.n++; attempts.set(ip,count); busy++;
    try{
      const [salt,digest]=stored.split('.');
      const actual=await derive(req.body.password,salt,32,options);
      if(!timingSafeEqual(actual,Buffer.from(digest,'hex'))){
        console.warn(new Date().toISOString(),'Acceso rechazado');
        return res.sendStatus(401);
      }
      attempts.delete(ip);
      sessions.delete(sid(req));
      const id=random();
      sessions.set(id,Date.now()+lifetime);
      console.info(new Date().toISOString(),'Sesión iniciada');
      res.cookie('tp_session',id,{...cookie,maxAge:lifetime}).sendStatus(204);
    }catch{res.sendStatus(503)}finally{busy--}
  });
  app.post('/api/logout',(req,res)=>{
    sessions.delete(sid(req));res.clearCookie('tp_session',cookie).sendStatus(204);
  });
  return {valid,enabled:!!stored};
};
module.exports.hash=hash;
