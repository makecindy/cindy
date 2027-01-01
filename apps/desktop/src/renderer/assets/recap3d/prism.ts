import * as T from 'three';

export function prism(scene: T.Scene, camera: T.PerspectiveCamera, series: number[]) {
  const clock = { value: 0 };
  const pearl = new T.ShaderMaterial({
    uniforms: { clock },
    vertexShader: `
      varying vec3 view,n,local;
      void main(){
        vec4 p=modelViewMatrix*vec4(position,1.);
        n=normalMatrix*normal;
        local=position;
        view=-p.xyz;
        gl_Position=projectionMatrix*p;
      }`,
    fragmentShader: `
      varying vec3 view,n,local;
      uniform float clock;
      float band(float x,float w){return exp(-x*x/(w*w));}
      void main(){
        vec3 N=normalize(n), V=normalize(view);
        vec3 r=reflect(-V,N);
        float f=1.-clamp(dot(V,N),0.,1.);
        float phase=dot(local,vec3(1.6,1.,.6))+.9*clock;
        float h=r.y+.29*sin(r.x*3.+phase*.67)+.22*r.z;
        vec3 film=.53+.47*cos(vec3(.0,2.2,4.25)+3.75*(h+f*1.45)+r.x*2.+phase);
        vec3 silver=mix(vec3(.19,.14,.41),vec3(.86,.93,1.),.49+.48*r.z);
        vec3 col=mix(silver,film,.46+.24*sin(r.z*3.+.4*phase));
        col=mix(col,vec3(.96,.95,1.),.58*band(h-.53,.39));
        col=mix(col,vec3(.07,.035,.21),.9*band(h+.21,.13));
        col=mix(col,vec3(.14,.09,.38),.6*band(r.x-.65,.09));
        col+=vec3(.9,.95,1.)*(.73*band(h+.025,.048)+.28*band(h-.22,.18));
        col+=vec3(1.,.93,.9)*(.82*band(h+.45,.022)+.76*band(r.x+.58,.05)*smoothstep(-.5,.23,r.y));
        col+=vec3(.7,.41,.17)*band(h+.52,.058);
        col=mix(col,film,.6*smoothstep(.48,.87,f));
        col+=vec3(.77,.88,1.)*pow(f,6.);
        gl_FragColor=vec4(col,1.);
      }`,
  });
  const sculpture = new T.Group();
  scene.add(sculpture);
  const knot = new T.Mesh(new T.TorusKnotGeometry(1.25, 0.42, 320, 56, 2, 3), pearl);
  sculpture.add(knot);
  const beads = new T.InstancedMesh(
    new T.SphereGeometry(1, 24, 16),
    new T.MeshPhysicalMaterial({
      color: 0x8e79ff,
      metalness: 0.32,
      roughness: 0.18,
      clearcoat: 1,
    }),
    series.length,
  );
  sculpture.add(beads);
  const light = new T.DirectionalLight(0xf9faff, 3);
  light.position.set(-4, 7, 2);
  scene.add(light, new T.HemisphereLight(0xfffaff, 0xe488bd, 1.7));
  const drops = new T.SphereGeometry(1, 42, 28);
  const satellites = Array.from({ length: 9 }, (_, i) => {
    const mesh = new T.Mesh(drops, pearl);
    mesh.scale.setScalar([0.27, 0.16, 0.12, 0.06, 0.08, 0.32, 0.13, 0.19, 0.1][i]);
    scene.add(mesh);
    return mesh;
  });
  const mat = new T.Matrix4();
  const wide = camera.aspect > 1;
  camera.fov = 41;
  camera.updateProjectionMatrix();
  return {
    update(t: number) {
      clock.value = t;
      const beat = (2 * Math.PI * t) / 4;
      const rush = Math.pow(0.5 + 0.5 * Math.cos(beat), 5);
      camera.position.z = (wide ? 8.6 : 9.6) - rush * 3.65;
      sculpture.rotation.set(0.44 * Math.sin(t * 0.69), 0.48 * t + 0.22 * Math.sin(beat), t * 0.4);
      sculpture.position.set(wide ? 1.78 : 0.26, (wide ? 0.1 : 0.96) + 0.15 * Math.sin(t * 1.8), 0);
      knot.rotation.x = 0.39 * Math.cos(0.8 * t);
      for (const [i, p] of series.entries()) {
        const a = (2 * Math.PI * i) / series.length + t * 0.22;
        const r = 2.51 + 0.25 * p + 0.09 * Math.cos(t * 2 + a * 6);
        const size = 0.018 + 0.044 * p;
        mat.makeScale(size, size, size);
        mat.setPosition(r * Math.cos(a), r * Math.sin(a), 0.48 * Math.sin(3 * a + t));
        beads.setMatrixAt(i, mat);
      }
      beads.instanceMatrix.needsUpdate = true;
      satellites.forEach((drop, i) => {
        const a = i * 2.4 + t * 0.24;
        drop.position.set(
          sculpture.position.x + (2.1 + i * 0.11) * Math.sin(a),
          sculpture.position.y + 2.23 * Math.cos(a),
          1.7 * Math.sin(a * 2 + 0.2 * i),
        );
      });
    },
  };
}
