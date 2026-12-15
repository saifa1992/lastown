// Authenticated shared API client. Reads may use a last-known snapshot; writes never silently fork local state.
(function (global) {
  const STORAGE_KEY = 'mutualelite_guesthouse_6rooms_v1';
  const RATES = { 'Day Rest': 150, 'Night': 350 };
  function createSixRooms(){return Array.from({length:6},(_,i)=>({id:i+1,name:`Room ${i+1}`,status:'Available',activeBookingId:null}));}
  function defaultState(){return {cashierName:'Cashier 1',rooms:createSixRooms(),bookings:[]};}
  function readLocal(){try{const d=JSON.parse(localStorage.getItem(STORAGE_KEY)||'null');if(!d||!Array.isArray(d.rooms))return defaultState();return {...defaultState(),...d,rooms:d.rooms,bookings:Array.isArray(d.bookings)?d.bookings:[]};}catch{return defaultState();}}
  function writeLocal(s){localStorage.setItem(STORAGE_KEY,JSON.stringify(s));}
  const isLocalFile = location.protocol === 'file:';
  async function apiRequest(url,options={}){
    const session=localStorage.getItem('lastown_session_user');
    if(!session){location.replace('/mobile/login?app='+ (location.pathname.includes('/mobile/admin')?'admin':'guesthouse'));throw new Error('Please sign in again.');}
    const response=await fetch(url,{...options,credentials:'same-origin',headers:{'Content-Type':'application/json',...(options.headers||{})}});
    const data=await response.json().catch(()=>({}));
    if(response.status===401){localStorage.removeItem('lastown_session_user');location.replace('/mobile/login?app='+(location.pathname.includes('/mobile/admin')?'admin':'guesthouse'));throw new Error('Session expired. Please sign in again.');}
    if(!response.ok)throw new Error(data.error||data.message||'The server rejected the request.');
    return data;
  }
  function localMutate(fn){const state=readLocal();fn(state);writeLocal(state);return {state,online:false};}
  global.MutualEliteGuestHouseClient={RATES,readLocal,writeLocal,apiRequest,
    async loadState(){
      const local=readLocal();
      if(isLocalFile&&global.posApi?.guesthouseLoadState){
        const remote=await global.posApi.guesthouseLoadState();
        if(!remote.ok)return {state:local,online:false,pending:remote.pending};
        const syncStatus=await global.posApi.guesthouseSyncStatus();
        const unresolved=syncStatus.some(item=>Number(item.count)>0 && item.status!=='synced');
        if(unresolved)return {state:local,online:false,pending:syncStatus};
        if(remote.state.bookings.length===0&&(local.bookings.length>0||local.rooms.some(room=>room.status!=='Available')||local.cashierName!=='Cashier 1')){
          try{const imported=await global.posApi.guesthouseImport(local);writeLocal(imported);return {state:imported,online:true,imported:true};}
          catch(error){return {state:local,online:false,migrationRequired:true,error};}
        }
        const localHasData=local.bookings.length>0||local.rooms.some(room=>room.status!=='Available')||local.cashierName!=='Cashier 1';
        if(localHasData&&remote.state.bookings.length>0&&JSON.stringify(local)!==JSON.stringify(remote.state)){
          if(!localStorage.getItem('mutualelite_guesthouse_pre_cloud_backup_v1'))localStorage.setItem('mutualelite_guesthouse_pre_cloud_backup_v1',JSON.stringify(local));
          writeLocal(remote.state);return {state:remote.state,online:true,backupPreserved:true};
        }
        writeLocal(remote.state);return {state:remote.state,online:true};
      }
      try{
        const state=await apiRequest('/api/guesthouse/state');
        if(state.bookings.length===0&&(local.bookings.length>0||local.rooms.some(room=>room.status!=='Available')||local.cashierName!=='Cashier 1')){
          const session=JSON.parse(localStorage.getItem('lastown_session_user')||'null');
          if(session?.role==='Administrator'){const imported=await apiRequest('/api/guesthouse/import',{method:'POST',body:JSON.stringify(local)});writeLocal(imported);return {state:imported,online:true,imported:true};}
          return {state:local,online:false,migrationRequired:true};
        }
        const localHasData=local.bookings.length>0||local.rooms.some(room=>room.status!=='Available')||local.cashierName!=='Cashier 1';
        if(localHasData&&state.bookings.length>0&&JSON.stringify(local)!==JSON.stringify(state)){
          if(!localStorage.getItem('mutualelite_guesthouse_pre_cloud_backup_v1'))localStorage.setItem('mutualelite_guesthouse_pre_cloud_backup_v1',JSON.stringify(local));
          writeLocal(state);return {state,online:true,backupPreserved:true};
        }
        writeLocal(state);return {state,online:true};
      }catch(error){if(error.message.includes('sign in'))throw error;return {state:local,online:false,error};}
    },
    async checkIn(payload){const pkg=payload.packageType==='Night'?'Night':'Day Rest';if(isLocalFile&&global.posApi?.guesthouseCheckIn){const requestId=payload.requestId|| (global.crypto?.randomUUID?global.crypto.randomUUID():`gh-${Date.now()}-${Math.random().toString(16).slice(2)}`);const command={...payload,requestId};try{const state=await global.posApi.guesthouseCheckIn(command);writeLocal(state);return {state,online:true,amount:RATES[pkg]};}catch{await global.posApi.guesthouseQueueAction('checkin',command);const result=localMutate(s=>{const room=s.rooms.find(r=>r.id===Number(payload.roomId));if(!room||room.status!=='Available')throw new Error('Selected room is not available.');const id=Date.now();s.bookings.unshift({id,roomId:room.id,roomName:room.name,guestName:String(payload.guestName||'Guest'),packageType:pkg,amount:RATES[pkg],cashierName:payload.cashierName||s.cashierName,checkedInAt:new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),status:'Active'});room.status='Occupied';room.activeBookingId=id;});return {...result,amount:RATES[pkg],queued:true};}}if(isLocalFile){const result=localMutate(s=>{const room=s.rooms.find(r=>r.id===Number(payload.roomId));if(!room||room.status!=='Available')throw new Error('Selected room is not available.');const id=Date.now();s.bookings.unshift({id,roomId:room.id,roomName:room.name,guestName:String(payload.guestName||'Guest'),packageType:pkg,amount:RATES[pkg],cashierName:payload.cashierName||s.cashierName,checkedInAt:new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),status:'Active'});room.status='Occupied';room.activeBookingId=id;});return {...result,amount:RATES[pkg]};}const state=await apiRequest('/api/guesthouse/checkin',{method:'POST',body:JSON.stringify({...payload,packageType:pkg})});writeLocal(state);return {state,online:true,amount:RATES[pkg]};},
    async checkOut(roomId){if(isLocalFile&&global.posApi?.guesthouseCheckOut){try{const state=await global.posApi.guesthouseCheckOut(roomId);writeLocal(state);return {state,online:true};}catch{await global.posApi.guesthouseQueueAction('checkout',{roomId});return localMutate(s=>{const room=s.rooms.find(r=>r.id===Number(roomId));if(!room)throw new Error('Room not found.');const b=s.bookings.find(x=>x.id===room.activeBookingId&&x.status==='Active');if(b)b.status='Completed';room.status='Available';room.activeBookingId=null;});}}if(isLocalFile)return localMutate(s=>{const room=s.rooms.find(r=>r.id===Number(roomId));if(!room)throw new Error('Room not found.');const b=s.bookings.find(x=>x.id===room.activeBookingId&&x.status==='Active');if(b)b.status='Completed';room.status='Available';room.activeBookingId=null;});const state=await apiRequest('/api/guesthouse/checkout',{method:'POST',body:JSON.stringify({roomId})});writeLocal(state);return {state,online:true};},
    async updateStatus(roomId,status){if(isLocalFile&&global.posApi?.guesthouseUpdateStatus){try{const state=await global.posApi.guesthouseUpdateStatus({roomId,status});writeLocal(state);return {state,online:true};}catch{await global.posApi.guesthouseQueueAction('status',{roomId,status});return localMutate(s=>{const room=s.rooms.find(r=>r.id===Number(roomId));if(!room)throw new Error('Room not found.');if(status==='Occupied'&&room.status!=='Occupied'&&!room.activeBookingId)throw new Error('Use check-in to occupy a room.');if(room.status==='Occupied'&&status!=='Occupied'){const b=s.bookings.find(x=>x.id===room.activeBookingId&&x.status==='Active');if(b)b.status='Completed';room.activeBookingId=null;}room.status=status;});}}if(isLocalFile)return localMutate(s=>{const room=s.rooms.find(r=>r.id===Number(roomId));if(!room)throw new Error('Room not found.');if(status==='Occupied'&&room.status!=='Occupied'&&!room.activeBookingId)throw new Error('Use check-in to occupy a room.');if(room.status==='Occupied'&&status!=='Occupied'){const b=s.bookings.find(x=>x.id===room.activeBookingId&&x.status==='Active');if(b)b.status='Completed';room.activeBookingId=null;}room.status=status;});const state=await apiRequest('/api/guesthouse/status',{method:'POST',body:JSON.stringify({roomId,status})});writeLocal(state);return {state,online:true};},
    async saveCashier(cashierName){if(isLocalFile&&global.posApi?.guesthouseSaveCashier){try{const state=await global.posApi.guesthouseSaveCashier(cashierName);writeLocal(state);return {state,online:true};}catch{await global.posApi.guesthouseQueueAction('cashier',{cashierName});return localMutate(s=>{s.cashierName=String(cashierName||'').trim();});}}if(isLocalFile)return localMutate(s=>{s.cashierName=String(cashierName||'').trim();});const state=await apiRequest('/api/guesthouse/cashier',{method:'POST',body:JSON.stringify({cashierName})});writeLocal(state);return {state,online:true};},
    async resetAll(){if(isLocalFile&&global.posApi?.guesthouseReset){try{const state=await global.posApi.guesthouseReset();writeLocal(state);return {state,online:true};}catch{await global.posApi.guesthouseQueueAction('reset',{});const state=defaultState();writeLocal(state);return {state,online:false,queued:true};}}if(isLocalFile){const state=defaultState();writeLocal(state);return {state,online:false};}const state=await apiRequest('/api/guesthouse/reset',{method:'POST'});writeLocal(state);return {state,online:true};},
    async logout(){if(isLocalFile&&global.posApi){await global.posApi.logout();return;}try{await apiRequest('/api/auth/logout',{method:'POST'});}finally{localStorage.removeItem('lastown_session_user');location.replace('/mobile/login?app='+(location.pathname.includes('/mobile/admin')?'admin':'guesthouse'));}}
  };
})(window);
