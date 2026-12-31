// Solo para pruebas locales. No establece conexiones con TikTok.
const {EventEmitter}=require('node:events');
const connector=require('tiktok-live-connector');
class Fake extends EventEmitter {
 constructor(user){super();this.user=user}
 async connect(){
   const info={roomInfo:{owner:{nickname:this.user}}};
   this.emit(connector.ControlEvent.CONNECTED,info);
   const amount=Number(this.user.slice(-1))||1;
   for(const n of [1,3])this.emit(connector.WebcastEvent.GIFT,{user:{uniqueId:'demo'},giftType:1,repeatCount:n,repeatEnd:n===3,diamondCount:amount,common:{msgId:String(n)},giftName:'Rosa'});
   return info;
 }
 async fetchAvailableGifts(){return []}
 disconnect(){}
}
require.cache[require.resolve('tiktok-live-connector')].exports={...connector,TikTokLiveConnection:Fake};
