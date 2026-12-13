import { MirrorFillHistory } from "@/components/MirrorFillHistory";
import { MirrorPanel } from "@/components/MirrorPanel";

export const metadata = { title: "Bbook" };

/** B-book: mirror her trades (settings, P/L, fills) and the fill history by day. */
export default function BbookPage() {
  return (
    <div className="space-y-5">
      <MirrorPanel />
      <MirrorFillHistory />
    </div>
  );
}
