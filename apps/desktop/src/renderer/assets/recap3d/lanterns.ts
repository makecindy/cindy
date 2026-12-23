import * as T from 'three';

export function lanterns(scene: T.Scene, camera: T.PerspectiveCamera, series: number[]) {
  const clock = { value: 0 };
  const sky = new T.Mesh(
    new T.PlaneGeometry(2, 2),
    new T.ShaderMaterial({
      depthWrite: false,
      uniforms: { clock, aspect: { value: camera.aspect } },
      vertexShader: `varying vec2 coord;
      void main(){coord=uv;gl_Position=vec4(position.xy,.9999,1.);}`,
      fragmentShader: `
      varying vec2 coord;
      uniform float clock,aspect;
      float hash(vec2 p){return fract(sin(dot(p,vec2(31.4,153.3)))*8154.36);}
      float wave(float x){return .5*sin(x*4.4)+.32*sin(x*8.7+3.)+.15*sin(26.*x)+.04*sin(81.*x)+.013*sin(228.*x);}
      void main(){
        vec2 p=vec2((coord.x-.5)*aspect,coord.y-.185);
        float deep=max(-p.y,0.)/.185;
        float ripple=sin(p.y*750.+clock*2.2+8.*sin(p.x*24.+p.y*23.))+sin(p.y*430.-clock+p.x*21.);
        p.y=abs(p.y);
        p.x+=ripple*.018*deep;
        float x=p.x-.15*aspect-.018*sin(clock*.24);
        float moon=length(vec2(x,p.y-.255-.004*clock));
        vec3 col=mix(vec3(.94,.37,.22),vec3(.09,.12,.28),smoothstep(-.13,.29,p.y));
        col=mix(col,vec3(.008,.028,.086),smoothstep(.23,.72,p.y));
        col+=vec3(.42,.19,.073)*exp(-moon*8.);
        col+=vec3(.67,.44,.23)*exp(-moon*24.);
        col+=vec3(.99,.84,.53)*(1.-smoothstep(.059,.061,moon));
        vec2 star=vec2(p.x,p.y)*90.;
        col+=.55*step(.93,hash(floor(star)))*(1.-smoothstep(.0,.095,length(fract(star)-.5)))*smoothstep(.18,.5,p.y);
        for(int i=0;i<5;i++){
          float k=float(i);
          float h=.14-.032*k+.046*wave(p.x*(2.+k*.52)+k*3.4+.013*clock);
          h+=.063*abs(p.x)*(.48+.52*cos(k));
          vec3 ridge=mix(vec3(.31,.16,.29),vec3(.016,.037,.1),k*.245);
          ridge+=exp(-abs(x)*6.)*vec3(.45,.14,.04)*(1.-k*.2);
          col=mix(col,ridge+.065*(h-p.y),smoothstep(-.001,.001,h-p.y));
        }
        if(deep>0.){
          col*=.58;
          col+=vec3(.95,.48,.11)*exp(-abs(x)*18.)*(.2+.24*ripple);
          col+=vec3(.035,.029,.075)*ripple;
        }
        gl_FragColor=vec4(col,1.);
      }`,
    }),
  );
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  scene.add(sky);
  const count = series.length + 145;
  const lamp = new T.InstancedMesh(
    new T.CylinderGeometry(0.53, 0.36, 1.25, 12, 1, true),
    new T.ShaderMaterial({
      side: T.DoubleSide,
      uniforms: { clock },
      vertexShader: `
      varying vec2 st; varying float seed;
      void main(){st=uv;seed=float(gl_InstanceID);
        gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);}`,
      fragmentShader: `
      varying vec2 st; varying float seed; uniform float clock;
      void main(){
        float v=st.y;
        float light=1.-smoothstep(.02,.94,v+.04*sin(6.*clock+seed));
        float rib=smoothstep(.44,.495,abs(fract(st.x*12.)-.5));
        vec3 col=mix(vec3(.94,.084,.005),vec3(1.3,.88,.24),light);
        col+=.1*cos(st.x*50.+seed);
        col*=1.-.22*rib;
        col+=vec3(.35,.28,.36)*(1.-smoothstep(.03,.31,v));
        col*=1.-.62*step(.97,v);
        gl_FragColor=vec4(col,1.);
      }`,
    }),
    count,
  );
  const halos = new T.InstancedMesh(
    new T.PlaneGeometry(6.7, 6.7),
    new T.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: T.AdditiveBlending,
      vertexShader: `varying vec2 st;
      void main(){st=uv-.5;gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);}`,
      fragmentShader: `varying vec2 st;
      void main(){
        float r=length(st);
        gl_FragColor=vec4(vec3(1.,.32,.034),.65*exp(-r*10.)*(1.-smoothstep(.3,.5,r)));
      }`,
    }),
    count,
  );
  lamp.frustumCulled = halos.frustumCulled = false;
  scene.add(lamp, halos);
  const body = new T.Object3D();
  const rand = (i: number) => T.MathUtils.euclideanModulo(Math.sin(i * 715.3 + 13) * 8247.1, 1);
  camera.fov = 54;
  camera.updateProjectionMatrix();
  return {
    update(t: number) {
      clock.value = t;
      camera.position.set(Math.cos(0.35 * t) * 0.68, 0.24 * Math.sin(0.44 * t), -t * 0.49);
      camera.rotation.set(0.014 * Math.sin(0.58 * t), 0.032 * Math.sin(0.36 * t), 0.021 * Math.cos(0.4 * t));
      for (let i = 0; i < count; i++) {
        const hero = i < series.length;
        const p = hero ? series[i] : 0.1;
        const z = hero ? 5 + rand(i + 221) * 33 : 23 + rand(i + 221) * 24;
        const phase = rand(i + 904) * Math.PI * 2;
        const x = (rand(i) - 0.5) * z * 1.3 * camera.aspect;
        const height = rand(i + 586);
        const size = hero ? 0.21 + 0.53 * p : 0.19;
        body.position.set(
          x + 0.39 * Math.sin(t * 0.45 + phase) + t * 0.055,
          z * (-0.34 + height * height * (hero ? 0.83 : 0.45)) +
            t * (0.075 + 0.235 * p) +
            0.1 * Math.cos(t + phase),
          -z,
        );
        if (i === 0 || i === 1 || i === 2) {
          const depth = [7.45, 10.7, 14.6][i];
          const at = t - i * 6;
          body.position.set(
            (i === 1 ? 1 : -1) * 1.35 * camera.aspect + 0.15 * Math.sin(at),
            -1.7 + at * 0.52,
            -depth,
          );
        }
        const range = camera.position.z - body.position.z;
        const fade = T.MathUtils.smoothstep(range, 1.4, 3.8);
        body.scale.setScalar((i < 3 ? 0.69 : size) * Math.max(0.0001, fade));
        body.rotation.set(0.04 * Math.sin(phase + t), phase + t * 0.25, 0.16 * Math.sin(t * 1.25 + phase));
        body.updateMatrix();
        lamp.setMatrixAt(i, body.matrix);
        body.rotation.set(0, 0, 0);
        body.position.y -= size * 0.19;
        body.updateMatrix();
        halos.setMatrixAt(i, body.matrix);
      }
      lamp.instanceMatrix.needsUpdate = halos.instanceMatrix.needsUpdate = true;
    },
  };
}
