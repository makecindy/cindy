export function winterLure(swat: (x: number, high: number) => void) {
  let origin: {x:number; y:number} | undefined, last: {x:number; y:number; at:number} | undefined;
  let axis: {x:number; y:number} | undefined, peak = 0, cooldown = 0;
  const reset = () => { last = origin = axis = undefined; peak = 0; };
  return { reset, move(x: number, y: number, at: number) {
    if (Math.abs(x) > 66 || y < -64 || y > 13 || at < cooldown) { reset(); return false; }
    if (!last || at-last.at > 320 || Math.hypot(x-last.x,y-last.y)>55) {
      reset(); origin = {x,y}; last = {x,y,at}; return false;
    }
    if (Math.hypot(x-last.x,y-last.y)<1.2 || !origin) return false;
    last = {x,y,at};
    const dx=x-origin.x, dy=y-origin.y, distance=Math.hypot(dx,dy);
    if (!axis && distance>=9) axis = {x:dx/distance,y:dy/distance};
    if (axis) {
      const projection=dx*axis.x+dy*axis.y;
      peak=Math.max(peak,projection);
      if (peak-projection>=6) {
        swat(Math.max(-1,Math.min(1,x/35)), Math.max(0,Math.min(1,(12-y)/48)));
        cooldown=at+960; reset();
      }
    }
    return true;
  }};
}
