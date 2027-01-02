export interface SpeakerView {
  ready:boolean;
  enrolled:boolean;
  level:string;
  enabled:boolean;
  canToggle:boolean;
  clips:number;
  failure?:string;
}
export interface SpeakerPage {
  close():void;
  stop():void;
  run(action:string,value?:string,started?:()=>void):Promise<SpeakerView>;
}
export class SpeakerFilter {
  supported():boolean;
  begin(reopen?:()=>void):SpeakerPage;
}
