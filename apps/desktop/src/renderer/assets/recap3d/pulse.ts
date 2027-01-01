import * as T from 'three';

export function pulse(scene: T.Scene, camera: T.PerspectiveCamera, series: number[]) {
  const clock = { value: 0 };
  const track = { value: 0 };
  const length = 130;
  const tube = new T.CylinderGeometry(5, 5, length, 112, 180, true);
  tube.rotateX(Math.PI / 2);
  tube.translate(0, 0, -length / 2);
  const bins = Array.from({ length: 25 }, (_, i) =>
    Math.max(
      ...series.slice(Math.floor((i * series.length) / 25), Math.ceil(((i + 1) * series.length) / 25)),
    ),
  );
  const levels = new T.DataTexture(
    new Uint8Array(bins.map((x) => Math.round(255 * x))),
    bins.length,
    1,
    T.RedFormat,
  );
  levels.needsUpdate = true;
  levels.wrapS = T.RepeatWrapping;
  const material = new T.ShaderMaterial({
    uniforms: { clock, track, levels: { value: levels } },
    side: T.DoubleSide,
    vertexShader: `
    uniform float clock,track;
    varying vec2 coords;
    varying float depth;
    void main(){
      vec3 p=position;
      depth=-p.z;
      coords=vec2(uv.x,depth+track);
      float j=clock*.73;
      float dist=depth*.034;
      p.xy+=vec2(sin(dist+j)-sin(j)-dist*cos(j),cos(dist-j*.85)-cos(j*.85)-dist*sin(j*.85))*4.25;
      gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
    }`,
    fragmentShader: `
    uniform sampler2D levels;
    uniform float clock,track;
    varying vec2 coords;
    varying float depth;
    float hash(float n){return fract(sin(n*47.39)*1786.14);}
    float glow(float d,float r){return exp(-abs(d)/r);}
    void main(){
      float z=coords.y;
      float x=coords.x+0.064*sin(z*.065+clock*.23)+0.012*sin(z*.14);
      float y=x*40.;
      float lane=mod(floor(y),40.);
      float a=fract(y)-.5;
      float seed=hash(lane);
      float b=fract(z*.034+seed*23.)-.5;
      float s=mod(z,8.);
      float row=floor(z/8.);
      float power=texture2D(levels,vec2((row+.5)/float(textureSize(levels,0).x),.5)).r;
      vec3 cyan=vec3(.02,.80,1.),coral=vec3(1.,.065,.018);
      float drift=.5-.5*cos(clock*1.570796);
      cyan=mix(cyan,vec3(.26,.12,1.),drift*.84);
      coral=mix(coral,vec3(1.,.18,.51),drift*.6);
      vec3 tint=mix(cyan,coral,step(.51,seed));
      vec3 base=vec3(.006,.011,.042);
      vec3 col=base+vec3(.065,.076,.14)*(.5+seed)*smoothstep(.0,.04,.5-abs(a))*smoothstep(.0,.35,s);
      col+=vec3(.09,.13,.18)*glow(abs(a)-.435,.01);
      col*=.3+.7*(s/8.);
      float run=smoothstep(-.45,-.28,b)*(1.-smoothstep(.12,.22,b));
      float band=glow(a,.12)*.85+glow(a,.35)*.32+1.5*(1.-smoothstep(.018,.052,abs(a)));
      col+=tint*band*(run+step(.84,seed))*(.22+1.8*step(.42,seed));
      col+=tint*glow(a,.019)*1.5;
      col+=vec3(1.,.86,.75)*glow(a,.07)*step(.88,seed);
      col+=tint*glow(s-2.,.16)*step(.24,abs(a))*step(.55,seed);
      col+=cyan*(1.-smoothstep(.008,.032,abs(fract(z*.95)-.5)))*step(.37,a);
      float d=s-1.;
      vec3 ring=mix(vec3(.15,.4,1.),vec3(1.,.12,.015),step(.56,power));
      float gate=glow(d,.89)*.38+glow(d,.13)*1.3+glow(d,.044)*1.4;
      col+=gate*ring*(.55+power)*smoothstep(.12,.2,abs(fract(x*7.+row*.1)-.5));
      col+=ring*glow(d-.43,.034);
      col+=vec3(.9,.94,1.)*glow(d,.045)*power;
      col*=1.-smoothstep(18.,110.,depth);
      gl_FragColor=vec4(col+base,1.);
    }`,
  });
  scene.add(new T.Mesh(tube, material));
  scene.background = new T.Color(0x030615);
  camera.fov = 89;
  camera.updateProjectionMatrix();
  return {
    update(t: number) {
      const beat = (2 * Math.PI * t) / 4;
      clock.value = t;
      track.value = t * 10 + 3.9 * Math.sin(beat) + 1.05 * Math.sin(2 * beat);
      camera.rotation.set(
        0.086 * Math.cos(0.74 * t),
        0.11 * Math.sin(0.81 * t),
        0.42 * Math.sin(t * 0.97) + 0.29 * t + 0.12 * Math.sin(beat),
      );
      camera.position.set(1.08 * Math.sin(t), 0.94 * Math.cos(t * 0.8), 0);
      camera.fov = 89 + 8 * Math.cos(beat);
      camera.updateProjectionMatrix();
    },
    release: () => levels.dispose(),
  };
}
