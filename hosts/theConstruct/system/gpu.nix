{ config, lib, pkgs, ... }:

{
  # NVIDIA RTX 3060 Ti
  services.xserver.videoDrivers = [ "nvidia" ];

  environment.systemPackages = with pkgs; [
    nvidia-vaapi-driver  # Hardware video decode for Steam/Chromium
  ];

  hardware.nvidia = {
    modesetting.enable = true;
    # Adds the nvidia-suspend / nvidia-resume / nvidia-hibernate services and
    # NVreg_PreserveVideoMemoryAllocations=1. Without it the driver throws
    # "NVRM: Xid 13 ... Graphics Exception" in clients on resume, which killed
    # hyprlock while it held the session lock (2026-09-19 14:13).
    powerManagement.enable = true;
    powerManagement.finegrained = false;
    # Open modules so PR #1542 can be patched in: 620.x frees a live
    # DevMemoryTable node after a failed DMA mapping insert, which under VRAM
    # pressure deadlocks the RM lock and freezes the machine (2026-12-30).
    # Drop the mkDriver override once nixpkgs ships a driver with the fix.
    open = true;
    nvidiaSettings = true;
    package = config.boot.kernelPackages.nvidiaPackages.mkDriver {
      version = "620.85.02";
      sha256_64bit = "sha256-fk2KHmkMo9S5vVZQ0ZRQuGTvlw600Kizp038uEOV5TQ=";
      sha256_aarch64 = "sha256-h30YwEDEoCJG7wpY3zQ9xgajWTrbn8NCvEnm/Tb4vfI=";
      openSha256 = "sha256-pMAfJikevW482raBJdRBfqMwP9tJemA2znTVJRumPCo=";
      settingsSha256 = "sha256-FNI2CPrH4Bwde4lHH4jiR8veuZLkz9mzJqnYfRRkMws=";
      persistencedSha256 = "sha256-VpnStvOPKS7teaUY3enObBuDSaS4F1p71ZyXBV8T8as=";
      patchesOpen = [ ./nvidia-620.85.02-1542.patch ];
    };
  };

  # Fix blank screen on boot
  boot.kernelParams = [ "nvidia_drm.modeset=1" ];
  boot.initrd.kernelModules = [ "nvidia" ];
  hardware.graphics.enable32Bit = true;
}
