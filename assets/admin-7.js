
(function(){
  var ITEMS=[{"t": "orders", "l": "الطلبات", "i": "fa-solid fa-list-check", "b": "pendingBadge"}, {"t": "products", "l": "المنتجات", "i": "fa-solid fa-boxes-stacked", "b": "lowStockBadge"}, {"t": "returns", "l": "المرتجعات", "i": "fa-solid fa-rotate-left", "b": "returnsBadge"}, {"t": "vendors", "l": "التجار", "i": "fa-solid fa-store"}], MORE="المزيد";
  var nav=document.getElementById('proBottomNav');
  if(!nav)return;
  ITEMS.forEach(function(it){
    var b=document.createElement('button');b.type='button';b.dataset.t=it.t;
    b.innerHTML='<i class="'+it.i+'"></i><span></span>';b.lastChild.textContent=it.l;
    if(it.b){var g=document.createElement('em');g.className='pbn-b';g.hidden=true;g.dataset.src=it.b;b.appendChild(g);}
    b.addEventListener('click',function(){if(typeof window.switchTab==='function'){window.switchTab(it.t);requestAnimationFrame(function(){var p=document.querySelector('.panel.active');var y=p?Math.max(0,Math.round(p.getBoundingClientRect().top+window.pageYOffset-8)):0;window.scrollTo({top:y,behavior:'smooth'});});}});
    nav.appendChild(b);
  });
  var more=document.createElement('button');more.type='button';more.innerHTML='<i class="fa-solid fa-ellipsis"></i><span></span>';more.lastChild.textContent=MORE;
  more.addEventListener('click',function(){var tc=document.querySelector('.tabs-container');if(tc)tc.scrollIntoView({behavior:'smooth',block:'start'});});
  nav.appendChild(more);
  var raf=0;
  function sync(){
    raf=0;
    var tc=document.querySelector('.tabs-container');
    var visible=!!(tc&&tc.offsetParent!==null);
    nav.hidden=!visible;document.body.classList.toggle('has-pbn',visible);
    if(!visible)return;
    var act=document.querySelector('.tabs-container .tab.active');
    var cur=act&&(act.dataset.tab||((act.getAttribute('onclick')||'').match(/switchTab\('([^']+)'/)||[])[1]);
    nav.querySelectorAll('button[data-t]').forEach(function(b){b.classList.toggle('on',b.dataset.t===cur);});
    nav.querySelectorAll('.pbn-b').forEach(function(g){
      var s=document.getElementById(g.dataset.src);var n=s?(parseInt(s.textContent,10)||0):0;
      g.hidden=!(n>0);g.textContent=n>99?'99+':String(n);
    });
  }
  function queue(){if(!raf)raf=requestAnimationFrame(sync);}
  new MutationObserver(queue).observe(document.body,{subtree:true,attributes:true,attributeFilter:['class','style','hidden'],childList:true,characterData:true});
  window.addEventListener('resize',queue);queue();
})();
