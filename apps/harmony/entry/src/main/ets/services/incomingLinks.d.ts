export interface LinkHost { id:string; name:string; }
export interface LinkReply {
  phase:string;
  hosts?:LinkHost[];
  name?:string;
  inviter?:string;
  owner?:string;
  provider?:string;
  device?:string;
  code?:string;
}
export class IncomingLinks {
  kind:string;
  gift:string;
  clear():void;
  failurePhase(action:string):string;
  run(action:string,value?:string):Promise<LinkReply>;
}
