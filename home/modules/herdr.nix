# herdr-core (hc) and herdr-app come from nixpkgs, so `hc update` refuses and a running core keeps the old build after a bump until `hc server restart`.
# Deliberately not enabled: linger and a boot `hc server start`; a boot core would capture the user manager env before Hyprland exports WAYLAND_DISPLAY/DISPLAY/HYPRLAND_INSTANCE_SIGNATURE, and herdr-core never refreshes a running core env.
{ pkgs, ... }:

{
  home.packages = [
    pkgs.herdr-core
    pkgs.herdr-desktop
  ];

  # herdr-core reads ~/.config/herdr-core/config.toml; we only set the pane shell.
  home.file.".config/herdr-core/config.toml".source = ../files/herdr-core/config.toml;

  # hc role templates for launching pi agents with their guard role preselected.
  home.file.".config/herdr-core/templates".source = ../files/herdr-core/templates;
}
