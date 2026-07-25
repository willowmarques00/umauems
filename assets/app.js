const onlyDigits = value => value.replace(/\D+/g, '');

function maskCpf(value) {
  const d = onlyDigits(value).slice(0, 11);
  return d
    .replace(/^(\d{3})(\d)/, '$1.$2')
    .replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3')
    .replace(/\.(\d{3})(\d)/, '.$1-$2');
}

function maskPhone(value) {
  const d = onlyDigits(value).slice(0, 11);
  if (d.length <= 10) return d.replace(/^(\d{2})(\d)/, '($1) $2').replace(/(\d{4})(\d)/, '$1-$2');
  return d.replace(/^(\d{2})(\d)/, '($1) $2').replace(/(\d{5})(\d)/, '$1-$2');
}

function maskCep(value) {
  return onlyDigits(value).slice(0, 8).replace(/^(\d{5})(\d)/, '$1-$2');
}

document.querySelectorAll('input[name="cpf"]').forEach(input => {
  input.addEventListener('input', () => input.value = maskCpf(input.value));
});

document.querySelectorAll('input[name*="telefone"], input[name="whatsapp"]').forEach(input => {
  input.addEventListener('input', () => input.value = maskPhone(input.value));
});

document.querySelectorAll('input[name="cep"]').forEach(input => {
  input.addEventListener('input', () => input.value = maskCep(input.value));
});
