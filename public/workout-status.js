// workout-status.js -- the status color rules: one exercise's sets against the rep
// range on screen, and the numbers on the Personal Wellness page.
// Pure: no DOM and no state. legacy.js and FitnessDashboard.jsx draw the color.
(function(){
  // The range inside a program slot's text: '3×6–10' -> 6 to 10, '3×8' -> 8 to 8,
  // '3×30–45 sec' -> seconds. null when there is none ('4×max', '1× 15 min').
  function workoutRange(text){
    var m=/^\d+×\s*(\d+)(?:[–-](\d+))?(.*)$/.exec(text||'');
    if(!m||/\b(min|rounds?)\b/.test(m[3]))return null;
    return {lo:+m[1],hi:+(m[2]||m[1]),sec:/\bsec\b/.test(m[3])};
  }

  // sets = [{r}] (reps, or seconds for a timed exercise). timed = the exercise
  // counts seconds. Returns 'help', 'keep', 'good' or '' for no rating.
  // Weight is never looked at, so less help on the assisted pull-up is not a drop.
  function workoutStatus(sets,text,timed){
    var range=workoutRange(text);
    // A rep exercise swapped into a timed slot (or the reverse) has no range.
    if(!range||range.sec!==!!timed)return '';
    var reps=(sets||[]).map(function(s){
      var v=s&&s.r;
      return v===undefined||v===null||String(v).trim()===''?NaN:+v;
    }).filter(function(n){return !isNaN(n);});   // a blank set is not a zero
    if(!reps.length)return '';
    if(reps.some(function(n){return n<range.lo;}))return 'help';
    return reps.every(function(n){return n>=range.hi;})?'good':'keep';
  }

  // ── Personal Wellness page ──
  // Same answers: 'good', 'keep', 'help' or '' for no rating. FitnessDashboard.jsx
  // draws the color. null or undefined is a missing number, never a zero.
  var MIN_READINGS=10;   // fewer than this is not enough to say what is usual
  function has(v){return typeof v==='number'&&isFinite(v);}
  function bands(v,good,keep){return !has(v)?'':v>=good?'good':v>=keep?'keep':'help';}

  // The middle half of someone's own readings, and their average. null under 10.
  function usualRange(values){
    var list=(values||[]).filter(has).sort(function(a,b){return a-b;});
    if(list.length<MIN_READINGS)return null;
    function at(q){
      var i=(list.length-1)*q,low=Math.floor(i),high=Math.ceil(i);
      return Math.round(list[low]+(list[high]-list[low])*(i-low));
    }
    var sum=list.reduce(function(a,b){return a+b;},0);
    return {lo:at(0.25),hi:at(0.75),avg:sum/list.length};
  }

  var wellness={
    usualRange:usualRange,
    // HRV and resting heart rate, against the person's own earlier readings.
    usual:function(v,history,lowerIsBetter){
      var range=usualRange(history);
      if(!has(v)||!range)return '';
      if(v>range.hi)return lowerIsBetter?'help':'good';
      if(v<range.lo)return lowerIsBetter?'good':'help';
      return 'keep';
    },
    // Active calories: at or over the average, or at least within the usual range.
    active:function(v,history){
      var range=usualRange(history);
      return !has(v)||!range?'':v>=range.avg?'good':v>=range.lo?'keep':'help';
    },
    sleep:function(min){return bands(min,7*60,6*60);},
    steps:function(n){return bands(n,8000,5000);},
    protein:function(eaten,target){return target>0?bands(eaten,target,target*0.8):'';},
    // Weekly sets for one muscle: 10 or more, 5 to 9, under 5 (target 10).
    sets:function(n,target){return bands(n,target,target/2);},
    // Lifting days done against the planned ones already past this week.
    week:function(done,due){
      if(done>=due)return done||due?'good':'';
      return due-done===1?'keep':'help';
    },
    energy:function(e){return {high:'good',good:'good',low:'keep',crashed:'help'}[e]||'';}
  };

  // Window for the browser, module.exports for `node --test` (test/workout-status.test.mjs).
  if(typeof window!=='undefined'){window.workoutRange=workoutRange;window.workoutStatus=workoutStatus;window.wellnessStatus=wellness;}
  if(typeof module!=='undefined'&&module.exports)module.exports={workoutRange:workoutRange,workoutStatus:workoutStatus,wellnessStatus:wellness};
})();
