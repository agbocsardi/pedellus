import { useState } from "react";
import { Avatar } from "./Avatar";
import mushrooms from "../Carpathians.xcassets/Chanterelles.imageset/Chanterelles.svg";
import ridge from "../Carpathians.xcassets/Ridge.imageset/Ridge.svg?inline";
import bird from "../Carpathians.xcassets/Bullfinch.imageset/Bullfinch.svg";
import berries from "../Carpathians.xcassets/Bilberry.imageset/Bilberry.svg";

/** Only mounted on the invitation and a truly empty conversation. */
export function Woodland({ pairing = false, busy = false }: { pairing?: boolean; busy?: boolean }) {
  const [exploring, setExploring] = useState(false);
  const detail = pairing ? "wild blueberries" : "chanterelles";
  return (
    <div className="woodland" data-open={exploring}>
      <img className="ridge" src={ridge} alt="" />
      <img className="undergrowth" src={pairing ? berries : mushrooms} alt="" />
      <img className="bullfinch" src={bird} alt="" />
      <button type="button" aria-label="Explore the Carpathians" aria-pressed={exploring}
        aria-description={`Show a bullfinch and ${detail}`} onClick={() => setExploring((open) => !open)}>
        <Avatar state={busy ? "thinking" : "idle"} smiling={exploring} />
      </button>
    </div>
  );
}
