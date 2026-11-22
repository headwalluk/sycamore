declare module "peercred" {
  import type { Socket } from "node:net";

  interface PeerCredentials {
    pid: number;
    uid: number;
    gid: number;
  }

  const peercred: {
    fromSock(socket: Socket): PeerCredentials;
    fromFd(fd: number): PeerCredentials;
  };

  export default peercred;
}
