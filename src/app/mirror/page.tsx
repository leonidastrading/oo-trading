import { redirect } from "next/navigation";

/** Old address: the mirror now lives on the Bbook tab. */
export default function MirrorPage() {
  redirect("/bbook");
}
