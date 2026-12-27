import { NetworksPage } from "~~/components/networks/NetworksPage";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({ title: "Networks", description: "Browse EFS v1 on any EVM chain" });

export default function Page() {
  return <NetworksPage />;
}
