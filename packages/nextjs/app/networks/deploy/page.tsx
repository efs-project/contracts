import { DeployPage } from "~~/components/networks/DeployPage";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({ title: "Deploy EFS v1", description: "Deploy EFS v1 to any EVM chain" });

export default function Page() {
  return <DeployPage />;
}
