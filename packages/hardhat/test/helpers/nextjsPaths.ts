// Lets a hardhat test load Explorer modules that import through the `~~/` alias
// (packages/nextjs/tsconfig.json). Import it before any such module.
import * as path from "path";
import { register } from "tsconfig-paths";

register({ baseUrl: path.join(__dirname, "../../../nextjs"), paths: { "~~/*": ["./*"] } });
