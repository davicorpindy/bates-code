import type { ImgHTMLAttributes } from "react";
import appIconUrl from "../../../../assets/prod/bates-slate-web-apple-touch-180.png";

export function BatesAppIcon(props: Omit<ImgHTMLAttributes<HTMLImageElement>, "src">) {
  return <img src={appIconUrl} alt="Bates Code" {...props} />;
}
