/* motteco 買い物カゴ: 商品ページを移動しても中身が残り、足していく形 */
(function(){
  var KEY='mottecoCartV1';
  var IDS=['craftbox','craftbag','startup-kit'];
  function sanitize(raw){
    var cart={};
    if(!raw||typeof raw!=='object')return cart;
    IDS.forEach(function(id){
      var qty=Math.max(0,Math.min(999,parseInt(raw[id],10)||0));
      if(qty>0)cart[id]=qty;
    });
    return cart;
  }
  function read(){
    try{return sanitize(JSON.parse(localStorage.getItem(KEY)||'{}'))}catch(e){return{}}
  }
  function write(cart){
    cart=sanitize(cart);
    try{
      if(Object.keys(cart).length)localStorage.setItem(KEY,JSON.stringify(cart));
      else localStorage.removeItem(KEY);
    }catch(e){}
    updateBadges(cart);
    return cart;
  }
  function count(cart){
    cart=cart||read();
    return IDS.reduce(function(sum,id){return sum+(cart[id]||0)},0);
  }
  function add(id,qty){
    var cart=read();
    qty=Math.max(0,Math.min(999,parseInt(qty,10)||0));
    if(IDS.indexOf(id)>=0&&qty>0)cart[id]=Math.min(999,(cart[id]||0)+qty);
    return write(cart);
  }
  function set(id,qty){
    var cart=read();
    qty=Math.max(0,Math.min(999,parseInt(qty,10)||0));
    if(IDS.indexOf(id)>=0){
      if(qty>0)cart[id]=qty;else delete cart[id];
    }
    return write(cart);
  }
  function clear(){return write({})}
  function updateBadges(cart){
    var n=count(cart);
    document.querySelectorAll('[data-cart-link]').forEach(function(el){
      el.textContent='カゴ（'+n+'）';
      el.setAttribute('aria-label','買い物カゴ、'+n+'点。注文ページへ');
    });
    document.querySelectorAll('[data-cart-count]').forEach(function(el){el.textContent=String(n)});
  }
  window.MottecoCart={read:read,write:write,add:add,set:set,clear:clear,count:count,updateBadges:updateBadges};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){updateBadges()});
  else updateBadges();
  window.addEventListener('storage',function(e){if(e.key===KEY)updateBadges()});
})();
