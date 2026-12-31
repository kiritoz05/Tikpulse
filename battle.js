const formats={
 '1v1':[1,2], '2v2':[1,1,2,2], '1v2':[1,2,2], '2v1':[1,1,2],
 '1v3':[1,2,2,2], '3v1':[1,1,1,2], 'ffa3':[1,2,3], 'ffa4':[1,2,3,4]
};
function lineup(users,mode){
 if(!Array.isArray(users)||!Object.hasOwn(formats,mode)||users.length!==formats[mode].length) return null;
 const names=users.map(x=>typeof x==='string'?x.trim().replace(/^@/,'').toLowerCase():'');
 if(new Set(names).size!==names.length||names.some(x=>!/^([a-z0-9._]{2,32})$/.test(x)))return null;
 return names.map((cleanUser,slot)=>({cleanUser,slot,team:formats[mode][slot]}));
}
module.exports={lineup,formats};
