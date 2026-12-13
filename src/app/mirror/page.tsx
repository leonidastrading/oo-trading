import { MirrorFillHistory } from "@/components/MirrorFillHistory";
import { MirrorPanel } from "@/components/MirrorPanel";

export const metadata = { title: "Inverse mirror" };

/** The inverse mirror on its own page (the same panel is at the top of the Stocks page). */
export default function MirrorPage() {
  return (
    <main className="mx-auto max-w-5xl space-y-4 p-4">
      <MirrorPanel />
      <MirrorFillHistory />
    </main>
  );
}
