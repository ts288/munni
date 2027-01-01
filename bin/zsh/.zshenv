# Only this first startup file lives in Munni. Return control to zsh for
# .zprofile, .zshrc, .zlogin and all future shells, including a custom ZDOTDIR.
if (( ${+MUNNI_USER_ZDOTDIR} )); then
  export ZDOTDIR=$MUNNI_USER_ZDOTDIR
  unset MUNNI_USER_ZDOTDIR
else
  unset ZDOTDIR
fi
if [[ -r ${ZDOTDIR-$HOME}/.zshenv ]]; then
  source "${ZDOTDIR-$HOME}/.zshenv"
fi

# A login profile or version manager can move another codex ahead of Munni.
_munni_codex_path() {
  local dir=${MUNNI_CLI:h}
  if [[ -n $dir && $path[1] != "$dir" && -x $dir/codex ]]; then
    path=("$dir" "${(@)path:#$dir}")
  fi
}
precmd_functions+=(_munni_codex_path)
