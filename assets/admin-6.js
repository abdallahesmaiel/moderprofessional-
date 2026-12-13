
(function(){
  var bar=document.getElementById('proNetBar'),t=null,wasOff=false;
  function show(msg,cls,auto){bar.textContent=msg;bar.className='show '+cls;clearTimeout(t);if(auto)t=setTimeout(function(){bar.className=''},auto);}
  function offline(){wasOff=true;show('⚠️ لا يوجد اتصال — البيانات المعروضة قد لا تكون محدّثة والتعديلات لن تُحفظ حتى يعود الاتصال','off',0);}
  function online(){if(!wasOff)return;wasOff=false;show('✅ عاد الاتصال — جارٍ مزامنة البيانات','on',3500);}
  window.addEventListener('offline',offline);window.addEventListener('online',online);
  if(!navigator.onLine)offline();
})();
