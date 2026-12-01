export class ControlSession {
 constructor(options:any);
 hello():any;
 receive(value:any):Promise<void>;
 close():Promise<void>|undefined;
}
