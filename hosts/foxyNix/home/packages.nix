{ pkgs, unstable, ... }: {
  home.packages = with pkgs; [
    # Game streaming client (connects to Sunshine on theConstruct)
    # NOTE: main nixpkgs (ffmpeg 9.0) broke moonlight-qt 6.1.0 (AVCodec.pix_fmts removed).
    # nixpkgs-unstable still has ffmpeg 8.1.2 which compiles it fine (prebuilt in cache).
    unstable.moonlight-qt

    # DDNet for map authoring and testing on this laptop. The rigs install the
    # same package from Documents/lanparty (modules/games.nix); both pins are on
    # 20.1.1, so a map is tested on the client the kids get. A rig bump can
    # leave this laptop a version behind, which is harmless for the map format.
    ddnet
    # Throwaway DDRace server for one map, never touching ~/.local/share/ddnet.
    (writeShellScriptBin "ddnet-test-map" (builtins.readFile ../../../home/files/ddnet-test-map))
  ];
}
