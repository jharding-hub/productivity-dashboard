// workout-status.js -- rates one exercise's sets against the rep range on screen.
// Pure: no DOM and no state. legacy.js draws the color from the answer.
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

  // Window for the browser, module.exports for `node --test` (test/workout-status.test.mjs).
  if(typeof window!=='undefined'){window.workoutRange=workoutRange;window.workoutStatus=workoutStatus;}
  if(typeof module!=='undefined'&&module.exports)module.exports={workoutRange:workoutRange,workoutStatus:workoutStatus};
})();
