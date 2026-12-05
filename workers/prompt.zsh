# Rexcel: in a cel of the rexcel session, start the zsh prompt with the cel's current address, e.g. "cel(1.0) ".
# Rex ignores OSC titles for shells, and labels change when cels split, so look the label up before each prompt.
# Source it from ~/.zshrc. Outside Rex, outside the rexcel session, or if rex fails, the prompt is left alone.
# A new cel's first prompt is drawn before the engine labels it, so that once a background check waits for the
# label and redraws the prompt when it arrives; later prompts never wait.
if [[ -n $REX_BLOCK ]] && (( $+commands[rex] )); then
  _rexcel_label() {
    local label
    label=$({ rex --timeout 1s block ls -s rexcel --json |
      awk -v id="\"$REX_BLOCK\"," '$1 == "\"block_id\":" { hit = ($2 == id) } hit && $1 == "\"label\":" { gsub(/[",]/, "", $2); print $2; exit }'; } 2>/dev/null)
    [[ $label =~ ^[01]*\.[01]*$ && $label != . ]] && print -r -- $label
  }
  # PROMPT is rebuilt from the prompt without the prefix, so it is never prefixed twice; if something else set
  # PROMPT since, that becomes the new base. A wrapped prompt is redrawn badly when a cel narrows (zsh repeats
  # its first line), so the base is cut from the left with … to leave 10 columns for typing.
  # Returns 1 if PROMPT is unchanged.
  _rexcel_set() {
    [[ $PROMPT == "$_rexcel_ps" ]] || _rexcel_base=$PROMPT
    while [[ $_rexcel_base == cel\(*\)\ * ]]; do _rexcel_base=${_rexcel_base#cel\(*\) }; done
    local p=$_rexcel_base
    [[ -n $1 && $p != *$'\n'* ]] && p="cel($1) %-10<…<$p%<<"
    [[ $p == "$PROMPT" ]] && return 1
    PROMPT=$p _rexcel_ps=$p
  }
  _rexcel_ready() {
    local fd=$1 label
    read -r -u $fd label
    zle -F $fd; exec {fd}<&-
    [[ -n $label ]] && _rexcel_set $label && zle reset-prompt
  }
  _rexcel_prompt() {
    local label=$(_rexcel_label)
    _rexcel_set $label
    if [[ -z $label && -z $_rexcel_waited ]]; then
      _rexcel_waited=1
      local fd
      exec {fd}< <(for i in {1..10}; do sleep 0.3; label=$(_rexcel_label) && { print -r -- $label; break; }; done)
      zle -F $fd _rexcel_ready
    fi
  }
  # When a cel narrows, the terminal rewraps the prompt line but zsh redraws only its last row, so the first
  # rows repeat above it. Clear them first: move up to where the prompt now starts.
  if (( ! $+functions[TRAPWINCH] )); then
    _rexcel_cols=$COLUMNS
    TRAPWINCH() {
      local old=$_rexcel_cols p s n
      _rexcel_cols=$COLUMNS
      [[ -o zle && $old -gt $COLUMNS && $PROMPT != *$'\n'* ]] || return 0
      p=${${PROMPT/\%-10<…</}/\%<</}
      s=${(%)p}; s=${(S)s//$'\e'\[*[a-zA-Z]}
      n=${#s}
      [[ $p != "$PROMPT" ]] && (( n > old - 10 )) && n=$(( old - 10 ))
      (( n /= COLUMNS )) && print -n -- "\e[${n}A\r\e[J" > /dev/tty && zle reset-prompt
      return 0
    }
  fi
  autoload -Uz add-zsh-hook && add-zsh-hook precmd _rexcel_prompt
fi
