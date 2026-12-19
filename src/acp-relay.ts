// Spawned by agy for one session. Only a private socket path crosses ACP.
// No upstream URLs, bearer tokens, local commands or argument lists.
import { connect } from "node:net";

const socket = connect(process.argv[2]!);
socket.on("error", () => process.exit(1));
process.stdout.on("error", () => process.exit(1));
process.stdin.pipe(socket).pipe(process.stdout);
socket.once("close", () => process.stdin.destroy());
