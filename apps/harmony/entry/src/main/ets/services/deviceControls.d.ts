export interface DeviceTerminal {
  start(): Promise<void>;
  write(data:string): Promise<void>;
  dispose(): void;
}
export class DeviceControls {
  inspect(): Promise<string[]>;
  perform(action:string): Promise<void>;
  terminal(notify:(phase:string,output:string)=>void):DeviceTerminal;
  dispose():void;
}
