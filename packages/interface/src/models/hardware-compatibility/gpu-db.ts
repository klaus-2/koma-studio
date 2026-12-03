import type { HardwareOverrides } from './types';

export interface GpuSpec {
  readonly vram: number;
  readonly bw: number;
  readonly cores: number;
}

export interface AppleSpec {
  readonly ram: number;
  readonly bw: number;
  readonly cpuCores: number;
  readonly gpuCores: number;
}

export interface SbcSpec {
  readonly ram: number;
  readonly bw: number;
  readonly gpuCores?: number;
  readonly vendor?: 'nvidia' | 'raspberry';
}

export const GPU_DB: Readonly<Record<string, GpuSpec>> = {
  "RTX 5090": { vram: 32, bw: 1792, cores: 21760 },
  "RTX 5080": { vram: 16, bw: 960, cores: 10752 },
  "RTX 5070 Ti": { vram: 16, bw: 896, cores: 8960 },
  "RTX 5070": { vram: 12, bw: 672, cores: 6144 },
  "RTX 5060 Ti 16GB": { vram: 16, bw: 448, cores: 4608 },
  "RTX 5060 Ti": { vram: 8, bw: 448, cores: 4608 },
  "RTX 5060": { vram: 8, bw: 448, cores: 3840 },
  "RTX 5050": { vram: 8, bw: 320, cores: 2560 },
  "RTX 4090": { vram: 24, bw: 1008, cores: 16384 },
  "RTX 4080 SUPER": { vram: 16, bw: 736, cores: 10240 },
  "RTX 4080": { vram: 16, bw: 717, cores: 9728 },
  "RTX 4070 Ti SUPER": { vram: 16, bw: 672, cores: 8448 },
  "RTX 4070 Ti": { vram: 12, bw: 504, cores: 7680 },
  "RTX 4070 SUPER": { vram: 12, bw: 504, cores: 7168 },
  "RTX 4070": { vram: 12, bw: 504, cores: 5888 },
  "RTX 4060 Ti 16GB": { vram: 16, bw: 288, cores: 4352 },
  "RTX 4060 Ti": { vram: 8, bw: 288, cores: 4352 },
  "RTX 4060": { vram: 8, bw: 272, cores: 3072 },
  "RTX 3090 Ti": { vram: 24, bw: 1008, cores: 10752 },
  "RTX 3090": { vram: 24, bw: 936, cores: 10496 },
  "RTX 3080 Ti": { vram: 12, bw: 912, cores: 10240 },
  "RTX 3080 12GB": { vram: 12, bw: 912, cores: 8960 },
  "RTX 3080": { vram: 10, bw: 760, cores: 8704 },
  "RTX 3070 Ti": { vram: 8, bw: 608, cores: 6144 },
  "RTX 3070": { vram: 8, bw: 448, cores: 5888 },
  "RTX 3060 Ti": { vram: 8, bw: 448, cores: 4864 },
  "RTX 3060": { vram: 12, bw: 360, cores: 3584 },
  "RTX 3050": { vram: 8, bw: 224, cores: 2560 },

  "RTX 5090 Laptop": { vram: 24, bw: 896, cores: 10496 },
  "RTX 5080 Laptop": { vram: 16, bw: 896, cores: 7680 },
  "RTX 5070 Ti Laptop": { vram: 12, bw: 672, cores: 5888 },
  "RTX 5070 Laptop": { vram: 8, bw: 384, cores: 4608 },
  "RTX 5060 Laptop": { vram: 8, bw: 384, cores: 3328 },
  "RTX 5050 Laptop": { vram: 8, bw: 384, cores: 2560 },

  "RTX 4090 Laptop": { vram: 16, bw: 576, cores: 9728 },
  "RTX 4080 Laptop": { vram: 12, bw: 432, cores: 7424 },
  "RTX 4070 Laptop": { vram: 8, bw: 256, cores: 4608 },
  "RTX 4060 Laptop": { vram: 8, bw: 256, cores: 3072 },
  "RTX 4050 Laptop": { vram: 6, bw: 192, cores: 2560 },

  "RTX 3080 Ti Laptop": { vram: 16, bw: 512, cores: 7424 },
  "RTX 3080 Laptop": { vram: 16, bw: 448, cores: 6144 },
  "RTX 3070 Ti Laptop": { vram: 8, bw: 448, cores: 5888 },
  "RTX 3070 Laptop": { vram: 8, bw: 448, cores: 5120 },
  "RTX 3060 Laptop": { vram: 6, bw: 336, cores: 3840 },
  "RTX 3050 Ti Laptop": { vram: 4, bw: 192, cores: 2560 },
  "RTX 3050 Laptop": { vram: 4, bw: 192, cores: 2048 },

  "RTX PRO 6000": { vram: 96, bw: 1792, cores: 24064 },
  "RTX PRO 5000": { vram: 48, bw: 1344, cores: 14080 }, // 110 SMs × 128, GDDR7 384-bit
  "RTX PRO 5000 72GB": { vram: 72, bw: 1344, cores: 14080 }, // same GPU, 3 GB GDDR7 modules
  "RTX 6000 Ada": { vram: 48, bw: 960, cores: 18176 },
  "RTX 5880 Ada": { vram: 48, bw: 960, cores: 14080 },
  "RTX 5000 Ada": { vram: 32, bw: 800, cores: 12800 },
  "RTX 4500 Ada": { vram: 24, bw: 432, cores: 7680 },
  "RTX 4000 SFF Ada": { vram: 20, bw: 320, cores: 6144 },
  "RTX 4000 Ada": { vram: 20, bw: 360, cores: 6144 },
  "RTX 3500 Ada": { vram: 12, bw: 432, cores: 5120 },
  "RTX 2000 Ada": { vram: 16, bw: 224, cores: 2816 },
  "RTX A6000": { vram: 48, bw: 768, cores: 10752 },
  "RTX A5500": { vram: 24, bw: 768, cores: 10240 },
  "RTX A5000": { vram: 24, bw: 768, cores: 8192 },
  "RTX A4500": { vram: 20, bw: 640, cores: 7168 },
  "RTX A4000": { vram: 16, bw: 448, cores: 6144 },
  "RTX A2000": { vram: 6, bw: 288, cores: 3328 },

  "RTX 2080 Ti": { vram: 11, bw: 616, cores: 4352 },
  "RTX 2080 SUPER": { vram: 8, bw: 496, cores: 3072 },
  "RTX 2080": { vram: 8, bw: 448, cores: 2944 },
  "RTX 2070 SUPER": { vram: 8, bw: 448, cores: 2560 },
  "RTX 2070": { vram: 8, bw: 448, cores: 2304 },
  "RTX 2060 SUPER": { vram: 8, bw: 448, cores: 2176 },
  "RTX 2060": { vram: 6, bw: 336, cores: 1920 },

  "RTX 2060 12GB": { vram: 12, bw: 336, cores: 2176 },
  "RTX 3050 6GB": { vram: 6, bw: 168, cores: 2304 },
  "RTX 3060 8GB": { vram: 8, bw: 240, cores: 3584 },

  "B200": { vram: 192, bw: 8000, cores: 20480 },
  "H200": { vram: 141, bw: 4800, cores: 16896 },
  "A100": { vram: 80, bw: 2039, cores: 6912 },
  "A100 40GB": { vram: 40, bw: 1555, cores: 6912 },
  "H100": { vram: 80, bw: 3350, cores: 14592 },
  "GB300-WS": { vram: 252, bw: 7100, cores: 20480 },
  "GB300": { vram: 288, bw: 8000, cores: 20480 },
  "GH200": { vram: 96, bw: 4000, cores: 16896 },
  "DGX Spark": { vram: 128, bw: 273, cores: 6144 },
  "L40": { vram: 48, bw: 864, cores: 18176 },
  "L40S": { vram: 48, bw: 864, cores: 18176 },
  "L20": { vram: 48, bw: 864, cores: 11776 },
  "L4": { vram: 24, bw: 300, cores: 7424 },
  "A10": { vram: 24, bw: 600, cores: 9216 },
  "A10G": { vram: 24, bw: 600, cores: 9216 },
  "T4": { vram: 16, bw: 300, cores: 2560 },
  "Tesla P40": { vram: 24, bw: 346, cores: 3840 },
  "Tesla V100 32GB": { vram: 32, bw: 900, cores: 5120 },
  "Tesla V100": { vram: 16, bw: 900, cores: 5120 },

  "RX 7900 XTX": { vram: 24, bw: 960, cores: 6144 },
  "RX 7900 XT": { vram: 20, bw: 800, cores: 5376 },
  "RX 7900 GRE": { vram: 16, bw: 576, cores: 5120 },
  "RX 7800 XT": { vram: 16, bw: 624, cores: 3840 },
  "RX 7700 XT": { vram: 12, bw: 432, cores: 3456 },
  "RX 7600 XT": { vram: 16, bw: 288, cores: 2048 },
  "RX 7600": { vram: 8, bw: 288, cores: 2048 },
  "RX 6900 XT": { vram: 16, bw: 512, cores: 5120 },
  "RX 6950 XT": { vram: 16, bw: 576, cores: 5120 },
  "RX 6800 XT": { vram: 16, bw: 512, cores: 4608 },
  "RX 6800": { vram: 16, bw: 512, cores: 3840 },
  "RX 6750 XT": { vram: 12, bw: 432, cores: 2560 },
  "RX 6700 XT": { vram: 12, bw: 384, cores: 2560 },
  "RX 6650 XT": { vram: 8, bw: 280, cores: 2048 },
  "RX 6600 XT": { vram: 8, bw: 256, cores: 2048 },
  "RX 6600": { vram: 8, bw: 224, cores: 1792 },
  "RX 6500 XT": { vram: 4, bw: 144, cores: 1024 },
  "RX 6400": { vram: 4, bw: 128, cores: 768 },

  "Arc A770": { vram: 16, bw: 560, cores: 4096 },
  "Arc A750": { vram: 8, bw: 512, cores: 3584 },
  "Arc A580": { vram: 8, bw: 512, cores: 3072 },
  "Arc A380": { vram: 6, bw: 186, cores: 1024 },
  "Arc Pro B70": { vram: 32, bw: 608, cores: 4096 }, // 32 Xe2-cores × 128, GDDR6 256-bit
  "Arc Pro B60": { vram: 24, bw: 456, cores: 2560 }, // 20 Xe2-cores × 128, GDDR6 192-bit

  "Arc B580": { vram: 12, bw: 456, cores: 2560 }, // 20 Xe2-cores, GDDR6 192-bit
  "Arc B570": { vram: 10, bw: 380, cores: 2304 }, // 18 Xe2-cores, GDDR6 160-bit

  "GTX 1660 Ti": { vram: 6, bw: 288, cores: 1536 },
  "GTX 1660 SUPER": { vram: 6, bw: 336, cores: 1408 },
  "GTX 1660": { vram: 6, bw: 192, cores: 1408 },
  "GTX 1650 SUPER": { vram: 4, bw: 192, cores: 1280 },
  "GTX 1650 Ti": { vram: 4, bw: 192, cores: 1024 },
  "GTX 1650": { vram: 4, bw: 128, cores: 896 },
  "GTX 1630": { vram: 4, bw: 96, cores: 512 },

  "GTX 1080 Ti": { vram: 11, bw: 484, cores: 3584 },
  "GTX 1080": { vram: 8, bw: 320, cores: 2560 },
  "GTX 1070 Ti": { vram: 8, bw: 256, cores: 2432 },
  "GTX 1070": { vram: 8, bw: 256, cores: 1920 },
  "GTX 1060 6GB": { vram: 6, bw: 192, cores: 1280 },
  "GTX 1060 3GB": { vram: 3, bw: 192, cores: 1152 },
  "GTX 1060": { vram: 6, bw: 192, cores: 1280 },
  "GTX 1050 Ti": { vram: 4, bw: 112, cores: 768 },
  "GTX 1050": { vram: 2, bw: 112, cores: 640 },

  "GTX 980 Ti": { vram: 6, bw: 336, cores: 2816 },
  "GTX 980": { vram: 4, bw: 224, cores: 2048 },
  "GTX 970": { vram: 4, bw: 224, cores: 1664 },
  "GTX 960": { vram: 2, bw: 112, cores: 1024 },
  "GTX 950": { vram: 2, bw: 105, cores: 768 },

  "Quadro RTX 8000": { vram: 48, bw: 672, cores: 4608 },
  "Quadro RTX 6000": { vram: 24, bw: 672, cores: 4608 },
  "Quadro RTX 5000": { vram: 16, bw: 448, cores: 3072 },
  "Quadro RTX 4000": { vram: 8, bw: 416, cores: 2304 },
  "Quadro RTX 3000": { vram: 6, bw: 336, cores: 1920 },
  "Quadro T2000": { vram: 4, bw: 128, cores: 1024 },
  "Quadro T1000": { vram: 4, bw: 128, cores: 896 },
  "T1200": { vram: 4, bw: 192, cores: 1024 },
  "NVIDIA T600": { vram: 4, bw: 192, cores: 896 },
  "NVIDIA T550": { vram: 4, bw: 112, cores: 1024 },
  "NVIDIA T500": { vram: 4, bw: 80, cores: 896 },

  "Quadro P5200": { vram: 16, bw: 230, cores: 2560 },
  "Quadro P5000": { vram: 16, bw: 288, cores: 2560 },
  "Quadro P4200": { vram: 8, bw: 224, cores: 1792 },
  "Quadro P4000": { vram: 8, bw: 192, cores: 1792 },
  "Quadro P3000": { vram: 6, bw: 168, cores: 1280 },
  "Quadro P3200": { vram: 6, bw: 192, cores: 1792 },
  "Quadro P2000": { vram: 5, bw: 140, cores: 1024 },
  "Quadro P1000": { vram: 4, bw: 82, cores: 640 },
  "Quadro P620": { vram: 4, bw: 96, cores: 512 },
  "Quadro P600": { vram: 2, bw: 64, cores: 384 },
  "Quadro P520": { vram: 2, bw: 48, cores: 384 },
  "Quadro P500": { vram: 2, bw: 64, cores: 256 },

  "Quadro M5500": { vram: 8, bw: 211, cores: 2048 },
  "Quadro M5000M": { vram: 8, bw: 160, cores: 1536 },
  "Quadro M4000M": { vram: 4, bw: 160, cores: 1024 },
  "Quadro M3000M": { vram: 4, bw: 160, cores: 1024 },
  "Quadro M2200": { vram: 4, bw: 140, cores: 1024 },
  "Quadro M2000M": { vram: 4, bw: 80, cores: 640 },
  "Quadro M1200": { vram: 4, bw: 128, cores: 640 },
  "Quadro M1000M": { vram: 2, bw: 80, cores: 512 },
  "Quadro M620": { vram: 2, bw: 80, cores: 512 },
  "Quadro M600M": { vram: 2, bw: 64, cores: 384 },
  "Quadro M520": { vram: 1, bw: 40, cores: 384 },
  "Quadro M500M": { vram: 2, bw: 16, cores: 384 },

  "Quadro K4200": { vram: 4, bw: 173, cores: 1344 },

  "Quadro K5100M": { vram: 8, bw: 160, cores: 1536 },
  "Quadro K5000M": { vram: 4, bw: 173, cores: 1344 },
  "Quadro K4100M": { vram: 4, bw: 115, cores: 1152 },
  "Quadro K4000M": { vram: 4, bw: 134, cores: 960 },
  "Quadro K3100M": { vram: 4, bw: 80, cores: 768 },
  "Quadro K3000M": { vram: 2, bw: 80, cores: 576 },
  "Quadro K2100M": { vram: 2, bw: 48, cores: 576 },
  "Quadro K2000M": { vram: 2, bw: 64, cores: 384 },
  "Quadro K1100M": { vram: 2, bw: 64, cores: 384 },
  "Quadro K1000M": { vram: 2, bw: 64, cores: 384 },
  "Quadro K620M": { vram: 2, bw: 16, cores: 384 },
  "Quadro K610M": { vram: 1, bw: 29, cores: 192 },
  "Quadro K510M": { vram: 1, bw: 19.2, cores: 192 },
  "Quadro K500M": { vram: 2, bw: 28.8, cores: 192 },

  "RTX A3000": { vram: 6, bw: 192, cores: 4096 },
  "RTX A3000 12GB": { vram: 12, bw: 336, cores: 4096 },
  "RTX A2000 8GB": { vram: 8, bw: 224, cores: 2560 },
  "RTX A1000": { vram: 4, bw: 224, cores: 2048 },
  "RTX A500": { vram: 4, bw: 112, cores: 2048 },

  "RX 5700 XT": { vram: 8, bw: 448, cores: 2560 },
  "RX 5700": { vram: 8, bw: 448, cores: 2304 },
  "RX 5600 XT": { vram: 6, bw: 288, cores: 2304 },
  "RX 5500 XT": { vram: 8, bw: 224, cores: 1408 },

  "RX 480": { vram: 8, bw: 256, cores: 2304 },
  "RX 470": { vram: 4, bw: 211, cores: 2048 }, // GDDR5 256-bit @ 6.6 Gbps

  "RX 590": { vram: 8, bw: 256, cores: 2304 },
  "RX 580": { vram: 8, bw: 256, cores: 2304 },
  "RX 570": { vram: 4, bw: 224, cores: 2048 },
  "RX 560": { vram: 4, bw: 112, cores: 1024 },

  "Radeon VII": { vram: 16, bw: 1024, cores: 3840 },
  "Vega 64": { vram: 8, bw: 484, cores: 4096 },
  "Vega 56": { vram: 8, bw: 410, cores: 3584 },

  "RX 9070 XT": { vram: 16, bw: 640, cores: 4096 },
  "RX 9070": { vram: 16, bw: 640, cores: 3584 },
  "RX 9060 XT 8GB": { vram: 8, bw: 320, cores: 2048 }, // Navi 44, GDDR6 128-bit 20Gbps
  "RX 9060 XT": { vram: 16, bw: 320, cores: 2048 }, // Navi 44, 16 GB SKU (default when size is omitted)

  "Radeon AI PRO R9700": { vram: 32, bw: 640, cores: 4096 },

  "RX 7900M": { vram: 16, bw: 720, cores: 4608 },
  "RX 7700S": { vram: 8, bw: 288, cores: 2048 },
  "RX 7600M XT": { vram: 8, bw: 288, cores: 2048 },
  "RX 7600M": { vram: 8, bw: 288, cores: 1792 },
  "RX 7600S": { vram: 8, bw: 288, cores: 1792 },

  "RX 6800M": { vram: 12, bw: 384, cores: 2560 },
  "RX 6700M": { vram: 10, bw: 320, cores: 2304 },
  "RX 6600M": { vram: 8, bw: 224, cores: 1792 },
  "RX 6500M": { vram: 4, bw: 144, cores: 1024 },

  "Ryzen AI MAX+ 395": { vram: 96, bw: 256, cores: 2560 },
  "Radeon 890M": { vram: 0, bw: 89, cores: 1024 },
  "Radeon 880M": { vram: 0, bw: 89, cores: 768 },
  "Radeon 780M": { vram: 0, bw: 89, cores: 768 },
  "Radeon 760M": { vram: 0, bw: 89, cores: 512 },
  "Radeon 680M": { vram: 0, bw: 77, cores: 768 },
  "Radeon 660M": { vram: 0, bw: 77, cores: 384 },
  "Vega 8": { vram: 0, bw: 51, cores: 512 },
  "Vega 7": { vram: 0, bw: 51, cores: 448 },

  "Arc A770M": { vram: 16, bw: 512, cores: 4096 },
  "Arc A550M": { vram: 8, bw: 224, cores: 2048 },
  "Arc A370M": { vram: 4, bw: 112, cores: 1024 },

  "Arc B390": { vram: 0, bw: 154, cores: 1536 }, // Series 3 (Panther Lake), 12 Xe3-cores, LPDDR5X-9600
  "Arc B370": { vram: 0, bw: 137, cores: 1280 }, // Series 3 (Panther Lake), 10 Xe3-cores, LPDDR5X-8533
  "Arc 140V": { vram: 0, bw: 137, cores: 1024 }, // Series 2 (Lunar Lake), 8 Xe2-cores, LPDDR5X-8533
  "Arc 130V": { vram: 0, bw: 137, cores: 896 }, // Series 2 (Lunar Lake), 7 Xe2-cores, LPDDR5X-8533
  "Arc 140T": { vram: 0, bw: 102, cores: 1024 }, // Series 2 (Arrow Lake H), 8 Xe-cores, DDR5-6400
  "Arc 130T": { vram: 0, bw: 102, cores: 896 }, // Series 2 (Arrow Lake H), 7 Xe-cores, DDR5-6400
  "Arc Graphics": { vram: 0, bw: 90, cores: 1024 }, // Series 1 (Meteor Lake H), 8 Xe-cores, DDR5-5600
  "Iris Xe": { vram: 0, bw: 68, cores: 96 },
  "Iris Plus": { vram: 0, bw: 50, cores: 64 },
  "UHD 770": { vram: 0, bw: 76, cores: 32 },
  "UHD 730": { vram: 0, bw: 76, cores: 24 },
  "UHD Graphics 630": { vram: 0, bw: 42, cores: 24 },
  "UHD Graphics 620": { vram: 0, bw: 34, cores: 24 },
};

export const APPLE_DB: Readonly<Record<string, AppleSpec>> = {
  "m6": { ram: 16, bw: 170, cpuCores: 12, gpuCores: 12 },
  "m5 ultra": { ram: 96, bw: 1200, cpuCores: 36, gpuCores: 80 },
  "m5 max": { ram: 36, bw: 614, cpuCores: 18, gpuCores: 40 },
  "m5 pro": { ram: 24, bw: 307, cpuCores: 18, gpuCores: 20 },
  "m5": { ram: 16, bw: 153, cpuCores: 10, gpuCores: 10 },
  "m4 max": { ram: 36, bw: 546, cpuCores: 16, gpuCores: 40 },
  "m4 pro": { ram: 24, bw: 273, cpuCores: 14, gpuCores: 20 },
  "m4": { ram: 16, bw: 120, cpuCores: 10, gpuCores: 10 },
  "m3 ultra": { ram: 96, bw: 819, cpuCores: 32, gpuCores: 80 },
  "m3 max": { ram: 36, bw: 400, cpuCores: 16, gpuCores: 40 },
  "m3 pro": { ram: 18, bw: 150, cpuCores: 12, gpuCores: 18 },
  "m3": { ram: 8, bw: 100, cpuCores: 8, gpuCores: 10 },
  "m2 ultra": { ram: 64, bw: 800, cpuCores: 24, gpuCores: 76 },
  "m2 max": { ram: 32, bw: 400, cpuCores: 12, gpuCores: 38 },
  "m2 pro": { ram: 16, bw: 200, cpuCores: 12, gpuCores: 19 },
  "m2": { ram: 8, bw: 100, cpuCores: 8, gpuCores: 10 },
  "m1 ultra": { ram: 64, bw: 800, cpuCores: 20, gpuCores: 64 },
  "m1 max": { ram: 32, bw: 400, cpuCores: 10, gpuCores: 32 },
  "m1 pro": { ram: 16, bw: 200, cpuCores: 10, gpuCores: 16 },
  "m1": { ram: 8, bw: 68, cpuCores: 8, gpuCores: 8 },
};

export const SBC_DB: Readonly<Record<string, SbcSpec>> = {
  "NVIDIA Jetson AGX Orin (32 GB)": { ram: 32, bw: 204.8, gpuCores: 1792, vendor: "nvidia" },
  "NVIDIA Jetson AGX Orin (64 GB)": { ram: 64, bw: 204.8, gpuCores: 2048, vendor: "nvidia" },
  "NVIDIA Jetson AGX Orin Industrial (64 GB)": { ram: 64, bw: 204.8, gpuCores: 2048, vendor: "nvidia" },
  "Raspberry Pi 5 (16 GB)": { ram: 16, bw: 32 },
  "Raspberry Pi 5 (8 GB)": { ram: 8, bw: 32 },
  "Raspberry Pi 5 (4 GB)": { ram: 4, bw: 32 },
  "Raspberry Pi 4 (8 GB)": { ram: 8, bw: 13 },
  "Raspberry Pi 4 (4 GB)": { ram: 4, bw: 13 },
};


export interface JetsonMatch {
  name: string;
  ram: number | null;
  bw: number;
  gpuCores: number | null;
}

export function matchJetsonAGXOrin(renderer: string): JetsonMatch | null {
  if (!/\bAGX[\s_-]+Orin\b/i.test(renderer)) return null;
  const industrial = /\bindustrial\b/i.test(renderer);
  const memory = renderer.match(/\b(32|64)\s*GB\b/i);
  const ram = industrial ? 64 : memory?.[1] ? Number(memory[1]) : null;
  const name = `NVIDIA Jetson AGX Orin${industrial ? ' Industrial' : ''}`;
  const profile = ram ? SBC_DB[`${name} (${ram} GB)`] : undefined;
  if (ram && !profile) return null;
  return {
    name: ram ? `${name} (${ram} GB)` : name,
    ram,
    bw: 204.8,
    gpuCores: profile?.gpuCores ?? null,
  };
}

export function isSanitizedRenderer(renderer: string | null | undefined): boolean {
  if (!renderer) return false;
  const name = renderer.trim();
  return /,?\s*or similar\s*$/i.test(name) || /^generic renderer$/i.test(name);
}

export interface SanitizedGpuFallback {
  unified: boolean;
  ramGB: number;
  bandwidth: number;
  cores: number | null;
}

export function getSanitizedGpuFallback(
  renderer: string | null | undefined,
  vendor: string | null | undefined,
): SanitizedGpuFallback | null {
  if (!renderer) return null;
  const r = renderer.toLowerCase();
  const v = (vendor ?? '').toLowerCase();

  if ((v.includes('amd') || v.includes('ati') || r.includes('radeon')) && r.includes('radeon hd 3200')) {
    return { unified: true, ramGB: 16, bandwidth: 55, cores: null };
  }

  if (
    (v.includes('intel') || r.includes('intel')) &&
    !r.includes('arc') &&
    (r.includes('hd graphics') || r.includes('uhd') || r.includes('iris') || r.includes('945gm'))
  ) {
    return { unified: true, ramGB: 16, bandwidth: 50, cores: null };
  }

  return null;
}

export function matchGPU(renderer: string): GpuSpec | null {
  const upper = renderer.toUpperCase().replace(/\(TM\)/g, '').replace(/\s+/g, ' ').trim();
  let best: GpuSpec | null = null;
  let bestLen = 0;
  for (const [name, data] of Object.entries(GPU_DB)) {
    if (upper.includes(name.toUpperCase()) && name.length > bestLen) {
      best = data;
      bestLen = name.length;
    }
  }
  return best;
}

export function matchGPUName(renderer: string): string | null {
  const upper = renderer.toUpperCase().replace(/\(TM\)/g, '').replace(/\s+/g, ' ').trim();
  let bestName: string | null = null;
  for (const name of Object.keys(GPU_DB)) {
    if (upper.includes(name.toUpperCase()) && (bestName === null || name.length > bestName.length)) {
      bestName = name;
    }
  }
  return bestName;
}

export function parseVRAMFromName(renderer: string): number | null {
  const m = renderer.match(/\((\d+)\s*GB\)/i) ?? renderer.match(/\b(\d+)\s*GB\b/i);
  const raw = m?.[1];
  if (!raw) return null;
  const gb = parseInt(raw, 10);
  return gb >= 1 && gb <= 128 ? gb : null;
}

export function matchApple(renderer: string): AppleSpec | null {
  const lower = renderer.toLowerCase();
  for (const [chip, data] of Object.entries(APPLE_DB)) {
    if (lower.includes(chip)) return data;
  }
  if (lower.includes('apple')) return APPLE_DB['m1'] ?? null;
  return null;
}

export function matchAppleKey(renderer: string): string | null {
  const lower = renderer.toLowerCase();
  for (const chip of Object.keys(APPLE_DB)) {
    if (lower.includes(chip)) return chip;
  }
  return null;
}

export function isAppleSiliconCheck(renderer: string): boolean {
  const r = renderer.toLowerCase();
  return (
    r.includes('apple') &&
    (/\bm[1-6]\b/.test(r) || r.includes('gpu'))
  );
}

export function cleanGPUName(renderer: string): string {
  let name = renderer
    .replace(/^ANGLE\s*\(\s*/, '')
    .replace(/\)\s*$/, '')
    .replace(/,\s*ANGLE Metal Renderer:\s*/, ' — ')
    .replace(/,\s*Unspecified Version\s*/i, '')
    .replace(/,\s*Direct3D.*$/i, '')
    .replace(/,\s*OpenGL.*$/i, '')
    .replace(/,\s*Vulkan.*$/i, '')
    .replace(/\s+Direct3D\d*/i, '')
    .replace(/vs_\d+_\d+.*$/, '')
    .replace(/\(0x[0-9A-Fa-f]+\)/g, '')
    .replace(/\s*\(\d+\s*GB\)/gi, '')
    .replace(/\s+\d+\s*GB\b/gi, '')
    .replace(/^(NVIDIA|AMD|Intel),\s*\1\b/i, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const metalMatch = name.match(/Apple\s*(?:—\s*)?(.+)/i);
  const appleName = metalMatch?.[1]?.trim();
  if (appleName) name = appleName;
  return name;
}

export function formatChipName(chip: string): string {
  return chip
    .split(' ')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export const RAM_OPTIONS: readonly number[] = [
  2, 4, 6, 8, 10, 12, 16, 18, 20, 24, 32, 36, 40, 48, 64, 80, 96, 128, 192, 256, 384, 512, 768, 1024,
];
export const GPU_COUNT_OPTIONS: readonly number[] = [1, 2, 3, 4, 6, 8];
export const SYSTEM_RAM_OPTIONS: readonly number[] = [
  4, 8, 16, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024,
];
export const BW_OPTIONS: readonly number[] = [
  50, 68, 100, 120, 150, 153, 170, 200, 224, 256, 273, 288, 300, 307, 346, 360, 408, 432, 448, 456, 504,
  546, 608, 614, 672, 768, 819, 960, 1008, 1024, 1200, 1792, 2039, 3350, 4000,
];

export function buildSelectOptions(presets: readonly number[], detected: number | null): number[] {
  const set = new Set(presets);
  if (detected !== null && detected > 0) set.add(detected);
  return Array.from(set).sort((a, b) => a - b);
}

export function getGPUCategory(name: string): string {
  if (
    name.includes('Ada') ||
    name.startsWith('RTX PRO') ||
    name.startsWith('RTX 6000') ||
    name.startsWith('RTX 4500') ||
    name.startsWith('RTX A') ||
    name.startsWith('Quadro') ||
    name.startsWith('NVIDIA T') ||
    /^T\d{3,4}$/.test(name)
  ) {
    return 'NVIDIA Pro';
  }
  if (
    /^tesla\b/i.test(name) ||
    /^(b200|h200|h100|a100|a10g|a10|gb300|gh200|dgx spark|l40|l40s|l20|t4)\b/i.test(name) ||
    /^L4$/i.test(name)
  ) {
    return 'NVIDIA Datacenter';
  }
  if (name.startsWith('RTX 50')) return 'NVIDIA RTX 50';
  if (name.startsWith('RTX 40')) return 'NVIDIA RTX 40';
  if (name.startsWith('RTX 30')) return 'NVIDIA RTX 30';
  if (name.startsWith('RTX 20')) return 'NVIDIA RTX 20';
  if (name.startsWith('GTX 16')) return 'NVIDIA GTX 16';
  if (name.startsWith('GTX 10')) return 'NVIDIA GTX 10';
  if (name.startsWith('GTX 9')) return 'NVIDIA GTX 9';
  if (/^Radeon (AI )?PRO\b/.test(name)) return 'AMD Pro';
  if (name.startsWith('RX 9')) return 'AMD RX 9000';
  if (name.startsWith('RX 7')) return 'AMD RX 7000';
  if (name.startsWith('RX 6')) return 'AMD RX 6000';
  if (name.startsWith('RX 5')) return 'AMD RX 5000';
  if (name === 'Radeon VII') return 'AMD Older';
  if (name.startsWith('Radeon') || name.startsWith('Ryzen') || /^Vega \d$/.test(name)) {
    return 'AMD Integrated';
  }
  if (name.startsWith('RX') || name.startsWith('Vega')) return 'AMD Older';
  if (/^Arc (Graphics|B3\d0|1\d0[VT])$/.test(name)) return 'Intel Integrated';
  if (name.startsWith('Arc')) return 'Intel Arc';
  if (name.startsWith('Iris') || name.startsWith('UHD')) return 'Intel Integrated';
  return 'Other';
}

export const DEVICE_CATEGORY_ORDER: readonly string[] = [
  'Apple Silicon',
  'NVIDIA RTX 50',
  'NVIDIA RTX 40',
  'NVIDIA RTX 30',
  'NVIDIA RTX 20',
  'NVIDIA GTX 16',
  'NVIDIA GTX 10',
  'NVIDIA GTX 9',
  'NVIDIA Pro',
  'NVIDIA Datacenter',
  'AMD RX 9000',
  'AMD Pro',
  'AMD RX 7000',
  'AMD RX 6000',
  'AMD RX 5000',
  'AMD Older',
  'AMD Integrated',
  'Intel Arc',
  'Intel Integrated',
  'SBC / Embedded',
];

export const CPU_ONLY_DEVICE_KEY = 'cpu:cpu-only';
export const CPU_ONLY_DISPLAY_NAME = 'CPU only';

export interface DeviceOption {
  value: string;
  label: string;
  category: string;
}

export function buildDeviceOptions(): DeviceOption[] {
  const options: DeviceOption[] = [];
  for (const [chip, data] of Object.entries(APPLE_DB)) {
    options.push({
      value: `apple:${chip}`,
      label: `${formatChipName(chip)} (${data.ram} GB)`,
      category: 'Apple Silicon',
    });
  }
  for (const [name, data] of Object.entries(GPU_DB)) {
    options.push({
      value: `gpu:${name}`,
      label: `${name} (${data.vram > 0 ? `${data.vram} GB` : 'shared'})`,
      category: getGPUCategory(name),
    });
  }
  for (const [name, data] of Object.entries(SBC_DB)) {
    options.push({
      value: `sbc:${name}`,
      label: `${name} — ${data.ram} GB`,
      category: 'SBC / Embedded',
    });
  }
  return options;
}

export function deviceKeyDisplayName(deviceKey: string): string {
  if (deviceKey === CPU_ONLY_DEVICE_KEY) return CPU_ONLY_DISPLAY_NAME;
  const name = deviceKey.slice(deviceKey.indexOf(':') + 1);
  return deviceKey.startsWith('apple:') ? `Apple ${formatChipName(name)}` : name;
}

export function getDeviceOverrides(deviceKey: string): HardwareOverrides | null {
  if (deviceKey === CPU_ONLY_DEVICE_KEY) {
    return {
      device: deviceKey,
      ramGB: 16,
      systemRAM: 16,
      memoryBandwidth: 50,
      gpuCores: 0,
      isAppleSilicon: false,
      isUnifiedMemory: false,
      isSbc: false,
      estimatedVRAM: null,
    };
  }
  if (deviceKey.startsWith('apple:')) {
    const data = APPLE_DB[deviceKey.slice(6)];
    if (!data) return null;
    return {
      device: deviceKey,
      ramGB: data.ram,
      memoryBandwidth: data.bw,
      gpuCores: data.gpuCores,
      isAppleSilicon: true,
      isUnifiedMemory: false,
      isSbc: false,
      estimatedVRAM: null,
    };
  }
  if (deviceKey.startsWith('gpu:')) {
    const data = GPU_DB[deviceKey.slice(4)];
    if (!data) return null;
    if (data.vram === 0) {
      return {
        device: deviceKey,
        ramGB: 16,
        memoryBandwidth: data.bw,
        gpuCores: data.cores,
        isAppleSilicon: false,
        isUnifiedMemory: true,
        isSbc: false,
        estimatedVRAM: null,
      };
    }
    return {
      device: deviceKey,
      ramGB: data.vram,
      memoryBandwidth: data.bw,
      gpuCores: data.cores,
      isAppleSilicon: false,
      isUnifiedMemory: false,
      isSbc: false,
      estimatedVRAM: data.vram,
      systemRAM: 16,
    };
  }
  if (deviceKey.startsWith('sbc:')) {
    const data = SBC_DB[deviceKey.slice(4)];
    if (!data) return null;
    return {
      device: deviceKey,
      ramGB: data.ram,
      memoryBandwidth: data.bw,
      isAppleSilicon: false,
      isUnifiedMemory: true,
      isSbc: true,
      gpuCores: data.gpuCores ?? 0,
      estimatedVRAM: null,
    };
  }
  return null;
}
