import { homedir } from "node:os";
import path from "node:path";

/** The folder of the broker state. The name is from the first owner of the broker, and running
 * clients connect to the socket in it. */
export const brokerStateDirectory = (): string =>
  path.join(homedir(), ".local/state/pi-agent-github");

/** The socket that the broker opens and that its clients connect to. */
export const brokerSocketPath = (): string =>
  process.env.PI_GITHUB_BROKER_SOCKET || path.join(brokerStateDirectory(), "broker.sock");
