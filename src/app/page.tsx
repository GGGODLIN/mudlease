import { DrillApp } from "@/components/drill-app";
import { Hero, Mechanics } from "@/components/intro";

export default function Home() {
  return <DrillApp hero={<Hero />} details={<Mechanics />} />;
}
