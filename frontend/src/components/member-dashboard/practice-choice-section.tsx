import Image from "next/image";
import groupPhoto from "@/assets/group-2.webp";

export function PracticeChoiceSection() {
  return (
    <section className="overflow-hidden rounded-[22px] border border-[#e6ebe3] bg-[#F3F7F0] shadow-[0_10px_32px_rgba(31,107,58,0.06)] sm:rounded-[24px]">
      <div className="grid items-stretch lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]">
        <div className="flex flex-col justify-center px-5 py-6 sm:px-8 sm:py-8 lg:px-10 lg:py-9 xl:px-12 xl:py-10">
          <h2 className="font-serif text-[1.4rem] leading-[1.15] font-bold tracking-tight text-[#1f6b3a] sm:text-[1.7rem] lg:text-[1.7rem] xl:text-[1.85rem]">
            One Session. Two Ways to Practise.
          </h2>
          <p className="mt-2 text-[15px] leading-snug font-bold text-black sm:mt-2.5 sm:text-[17px] lg:text-[18px]">
            Two Trainers. Mat Yoga &amp; Chair Yoga. Your Choice.
          </p>
          <p className="mt-3 max-w-[540px] text-[13px] leading-relaxed text-[#5f6f64] sm:text-[14px] lg:text-[15px]">
            One trainer demonstrates mat yoga while another demonstrates
            corresponding modified chair movements simultaneously.
          </p>
          <p className="mt-2.5 max-w-[540px] text-[13px] leading-relaxed text-[#5f6f64] sm:text-[14px] lg:text-[15px]">
            Whether you prefer practising on a mat or using a chair, you can
            follow whichever version feels comfortable for you.
          </p>
        </div>

        <div className="relative min-h-[220px] bg-[#e7efe3] sm:min-h-[280px] lg:min-h-[340px]">
          <Image
            src={groupPhoto}
            alt="Two trainers demonstrating chair yoga and mat yoga at The Healing Mat"
            fill
            sizes="(max-width: 1024px) 100vw, 54vw"
            className="object-cover object-center"
          />
        </div>
      </div>
    </section>
  );
}
