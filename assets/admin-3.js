
(function(){
  var ICON={danger:'fa-trash-can',warning:'fa-triangle-exclamation',success:'fa-circle-check',info:'fa-circle-question'};
  function clean(m){return String(m==null?'':m).replace(/^[\s⚠️\u{1F514}❗❓✅]+/u,'').trim();}
  function detect(m){
    if(/إلغاء تنشيط|الخروج|استعادة/.test(m))return 'warning';
    if(/حذف|مسح|رفض|تفريغ|تصفير/.test(m))return 'danger';
    if(/استلام|اعتماد|تسجيل مرتجع|تنشيط/.test(m))return 'success';
    return 'warning';
  }
  var TITLES={danger:'تأكيد الإجراء',warning:'هل أنت متأكد؟',success:'تأكيد العملية',info:'تنبيه'};
  function open(msg,o){
    o=o||{};
    return new Promise(function(res){
      var text=clean(msg),type=o.type||detect(text),prev=document.activeElement;
      var ov=document.createElement('div');ov.className='pro-dlg-overlay';
      ov.setAttribute('role','alertdialog');ov.setAttribute('aria-modal','true');
      var d=document.createElement('div');d.className='pro-dlg '+type;
      var ic=document.createElement('div');ic.className='pro-dlg-icon';ic.innerHTML='<i class="fa-solid '+ICON[type]+'"></i>';
      var t=document.createElement('div');t.className='pro-dlg-title';t.textContent=o.title||(type==='danger'&&/حذف/.test(text)?'تأكيد الحذف':TITLES[type]);
      var m=document.createElement('div');m.className='pro-dlg-msg';m.textContent=text;
      d.append(ic,t,m);
      var inp=null;
      if(o.prompt){
        inp=document.createElement('input');inp.type='text';inp.className='pro-dlg-input';inp.value=o.value||'';inp.placeholder=o.placeholder||'';
        d.appendChild(inp);
        if(o.chips&&o.chips.length){var cw=document.createElement('div');cw.className='pro-dlg-chips';
          o.chips.forEach(function(c){var b=document.createElement('button');b.type='button';b.className='pro-dlg-chip';b.textContent=c;b.onclick=function(){inp.value=c;inp.focus();};cw.appendChild(b);});
          d.appendChild(cw);}
      }
      var a=document.createElement('div');a.className='pro-dlg-actions';
      var ok=document.createElement('button');ok.type='button';ok.className='pro-dlg-ok';
      ok.textContent=o.okText||(type==='danger'?'نعم، متابعة':type==='success'?'تأكيد':'متابعة');
      var no=document.createElement('button');no.type='button';no.className='pro-dlg-cancel';no.textContent=o.cancelText||'إلغاء';
      a.append(ok,no);d.appendChild(a);ov.appendChild(d);document.body.appendChild(ov);
      requestAnimationFrame(function(){ov.classList.add('show');});
      (inp||(type==='danger'?no:ok)).focus();
      var closed=false;
      function close(v){
        if(closed)return;closed=true;
        document.removeEventListener('keydown',key,true);ov.classList.remove('show');
        setTimeout(function(){ov.remove();},250);
        if(prev&&prev.focus)try{prev.focus();}catch(e){}
        res(v);
      }
      var val=function(yes){return o.prompt?(yes?inp.value:null):!!yes;};
      function key(e){
        if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close(val(false));}
        else if(e.key==='Enter'&&inp&&document.activeElement===inp){e.preventDefault();close(val(true));}
        else if(e.key==='Tab'){var f=d.querySelectorAll('button,input');if(!f.length)return;var fi=f[0],la=f[f.length-1];
          if(e.shiftKey&&document.activeElement===fi){e.preventDefault();la.focus();}else if(!e.shiftKey&&document.activeElement===la){e.preventDefault();fi.focus();}}
      }
      document.addEventListener('keydown',key,true);
      ok.addEventListener('click',function(){close(val(true));});
      no.addEventListener('click',function(){close(val(false));});
      ov.addEventListener('click',function(e){if(e.target===ov)close(val(false));});
    });
  }
  window.proConfirm=function(m,o){return open(m,o);};
  window.proPrompt=function(m,v,o){o=o||{};o.prompt=true;o.value=v||'';o.type=o.type||'danger';return open(m,o);};
  window.alert=function(m){open(m,{type:'info',title:'تنبيه'});};
  window.proStepper=function(labels,idx,finished){
    return '<div class="pro-stepper">'+labels.map(function(l,i){
      var cls=(finished||i<idx)?' done':(i===idx?' cur':'');
      return '<div class="ps-step'+cls+'"><span class="ps-dot">'+(cls===' done'?'<i class="fa-solid fa-check"></i>':(i+1))+'</span><span class="ps-lbl">'+l+'</span></div>';
    }).join('')+'</div>';
  };
  window.playNewOrderSound=function(){
    try{var C=window.AudioContext||window.webkitAudioContext;var c=new C();
      [880,1175].forEach(function(f,i){var o=c.createOscillator(),g=c.createGain();o.type='sine';o.frequency.value=f;o.connect(g);g.connect(c.destination);
        var t=c.currentTime+i*.18;g.gain.setValueAtTime(.0001,t);g.gain.exponentialRampToValueAtTime(.25,t+.02);g.gain.exponentialRampToValueAtTime(.0001,t+.3);o.start(t);o.stop(t+.32);});
    }catch(e){}
  };
})();
