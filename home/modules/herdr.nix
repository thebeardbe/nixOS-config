# Herdr: the desktop app (herdr-app) and the herdr-core backend it drives
# (herdr-core, aliased `hc`). The `herdr` TUI multiplexer is deliberately not
# installed; kitty + herdr-core is the workflow here.
#
# Both come from nixpkgs, so `hc update` will refuse (the binary is in the
# store) and updates arrive with the weekly flake bump. After a herdr-core
# version bump the running core stays on the old build until `hc server
# restart`; that is herdr-core's own lifecycle, not something a unit manages.
#
# Deliberately NOT enabled:
#   * linger: the machines are single-user and the core starts on demand, so
#     linger would only add "core up before anyone logs in". Worse, a core
#     started at boot would capture the user manager's environment before
#     Hyprland exports WAYLAND_DISPLAY/DISPLAY/HYPRLAND_INSTANCE_SIGNATURE to
#     it (hyprland.lua's dbus-update-activation-environment line runs at session
#     start), and herdr-core does not refresh a running core's environment, so
#     GUI apps launched from a pane would fail until `hc server restart
#     --fresh`. Started on demand after login, the core inherits the full
#     session environment.
#   * a boot oneshot `hc server start`: same reason, the core would predate the
#     graphical session's exports.
{ pkgs, ... }:

{
  home.packages = [
    pkgs.herdr-core
    pkgs.herdr-desktop
  ];

  # herdr-core reads ~/.config/herdr-core/config.toml; the only setting we own
  # is the pane shell, so panes match a kitty tab (see the file header).
  home.file.".config/herdr-core/config.toml".source = ../files/herdr-core/config.toml;
}
