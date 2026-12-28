{ pkgs, unstable, theme, ... }:

{
  home.packages = with pkgs; [
    # Communication & Productivity
    obsidian         # Note-taking / knowledge base
    # Discord 1.0.171 dropped the legacy module updater, and the new hosts only
    # load local modules when resources/build_info.json sets `disableUpdater` and
    # `localModulesRoot`. Without both keys the client dies with
    # "Cannot find module 'discord_desktop_core'" (nixpkgs#587050, fixed upstream
    # after this pin, 2026-12-02). nixpkgs already stages modules/ in the store,
    # so only the manifest needs the two keys. Delete this override once the
    # pinned nixpkgs carries the fix; verify with:
    #   grep -c disableUpdater $(nix eval --raw --impure --expr \
    #     'let f=builtins.getFlake "'$PWD'"; p=f.inputs.nixpkgs.legacyPackages.x86_64-linux;
    #      in p.discord.unwrappedDiscord.outPath')/opt/Discord/resources/build_info.json
    (discord.override {
      unwrappedDiscord = discord.unwrappedDiscord.overrideAttrs (old: {
        nativeBuildInputs = (old.nativeBuildInputs or [ ]) ++ [ pkgs.jq ];
        postInstall = (old.postInstall or "") + ''
          for app in "$out"/opt/*/; do
            ${pkgs.jq}/bin/jq --arg root "''${app}modules" \
              '. + { disableUpdater: true, localModulesRoot: $root }' \
              "$app/resources/build_info.json" > build_info.json
            install -m444 build_info.json "$app/resources/build_info.json"
          done
        '';
      });
    })               # Voice/text chat
    unstable.signal-desktop   # Encrypted messaging (from unstable for latest version)
    firefox          # Web browser
    chromium         # Alternative web browser
    enpass           # Password manager

    # Fonts & UI
    nerd-fonts.fira-code
    nerd-fonts.jetbrains-mono
    nerd-fonts.meslo-lg    
    networkmanagerapplet   # NM tray icon (launched in Hyprland's exec-once)
    pavucontrol            # PulseAudio volume mixer
    pamixer                # CLI volume control (used in Hyprland keybinds)
    playerctl              # MPRIS media control (used to detect video playback)
    fastfetch              # System info display
    nwg-look               # GTK settings GUI for Hyprland
    tree                   # Directory tree viewer
    btop                   # Resource monitor (used in Waybar battery onClick)
    eza                    # Modern ls replacement (used in Zsh ls alias)
    bat                    # cat replacement with syntax highlighting
    brightnessctl          # Brightness control (used in Hyprland keybinds)

    # Hyprland ecosystem
    hyprlock               # Lockscreen
    hypridle               # Auto-sleep/idle daemon
    hyprshot               # Screenshot tool
    wl-clipboard           # Wayland clipboard (wl-copy/wl-paste for kitty/terminal copy)
    fuzzel                 # Application launcher (Super + Space)
    # packet 0.5.3 (what nixpkgs ships) vendors bluer 0.17.3, which no longer
    # compiles under the rustc in 27.05.20261226: E0277 "the trait bound
    # `!: ReadAll` is not satisfied" from the zbus macro, 19 errors, and the
    # weekly flake update fails on it. Upstream 0.7.3 is the release that
    # carries the fixed zbus/bluer. Delete this override once nixpkgs ships
    # >= 0.7.3 (check: nix eval --raw .#nixosConfigurations.theConstruct.pkgs.packet.version).
    (packet.overrideAttrs (old: rec {
      version = "0.7.3";
      src = fetchFromGitHub {
        owner = "nozwock";
        repo = "packet";
        tag = version;
        hash = "sha256-1dSdvWScywpNlZZ+ZNK/5KH+uCfFgo/PuAf7T1yvdQA=";
      };
      cargoDeps = rustPlatform.fetchCargoVendor {
        pname = "packet";
        inherit version src;
        hash = "sha256-jseOUOEykYBOYldY1YeuCMyB4cQSlCNthRez3rBOcy0=";
      };
    }))                   # Quick Share client for Linux (native Android Quick Share protocol)
    kitty                  # Terminal emulator
    hyprpaper              # Dynamic wallpaper manager
    wlogout                # Power menu

    # Media
    mpv                    # Video/audio player (local files + network streams)
    yt-dlp                 # Lets mpv stream from YouTube and similar sites

    # 3D printing
    orca-slicer            # Slicer for Bambu/Prusa/others (2.4.2, matches upstream)

    # File management
    cosmic-files           # GUI file browser (Rust/COSMIC, Wayland-native, mouse-first)

    # Development
    # Bare nixpkgs python3 ships no pip, so the interpreter is wrapped with pip,
    # setuptools and wheel. Packages install into a venv, never into the store.
    (python3.withPackages (ps: [ ps.pip ps.setuptools ps.wheel ]))
    uv                     # Provides uvx, which runs the jcodemunch-mcp MCP server (fetched from PyPI at call time)

    # Utilities
    wtype                  # Virtual keyboard input (Moonlight streaming key injection)
    fzf                    # Fuzzy finder (used by pick-wallpaper)
    screen                 # Terminal multiplexer
    libnotify              # Notification daemon (notify-send)
    swaynotificationcenter # Notification center UI
    unzip                  # Info-ZIP unzip (file managers and scripts call `unzip` by name)

    # Yazi dependencies (previews, search)
    ffmpegthumbnailer      # Video thumbnails
    jq                     # JSON previews
    poppler                # PDF previews
    fd                     # Fast file search
    ripgrep                # Fast content search

    # Shared libraries (Electron apps, yazi SFTP)
    glib                   # GLib (provides 'gio' for SFTP mounting)
    expat                  # XML parser (needed by some Electron apps)
    libxshmfence           # Shared memory fence (needed by Chromium/Electron)
    libGL                  # OpenGL library

    # Report a system update that the weekly check has built but not activated.
    # The weekly timer no longer switches (a kernel/NVIDIA bump breaks the GPU
    # until reboot), so this is how you see what is waiting.
    (writeShellScriptBin "os-update-status" ''
      marker="$HOME/.cache/nixos-update-available"
      if [ -s "$marker" ]; then
        cat "$marker"
        echo ""
        echo "It is already the boot default, so just:  reboot   (when convenient)"
      else
        echo "No staged update."
        echo "The check runs weekly (Monday ~04:00, nix-flake-update.timer)."
        echo "Run it now with:  sudo systemctl start nix-flake-update"
      fi
    '')

    # SFTP mounting in Yazi
    sshfs
  ];
}
