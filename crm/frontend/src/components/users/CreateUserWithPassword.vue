<template>
  <v-card class="mb-4">
    <v-card-title>Tạo nhân viên bằng mật khẩu</v-card-title>
    <v-card-text>
      <form @submit.prevent="create">
        <v-text-field v-model="fullName" label="Họ và tên" required maxlength="80" />
        <v-text-field v-model="email" label="Email" type="email" maxlength="254" />
        <v-text-field v-model="phone" label="Số điện thoại" type="tel" maxlength="30" />
        <v-text-field
          v-model="password"
          label="Mật khẩu ban đầu"
          type="password"
          autocomplete="new-password"
          minlength="8"
          required
        />
        <p v-if="error" role="alert" class="text-error mb-3">{{ error }}</p>
        <p v-if="createdName" role="status" class="mb-3">Đã tạo nhân viên {{ createdName }}.</p>
        <v-btn type="submit" color="primary" :loading="saving">Tạo nhân viên</v-btn>
      </form>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { api } from '@/api';

const emit = defineEmits<{ created: [] }>();
const fullName = ref('');
const email = ref('');
const phone = ref('');
const password = ref('');
const error = ref('');
const createdName = ref('');
const saving = ref(false);

async function create() {
  error.value = '';
  createdName.value = '';
  if (!email.value.trim() && !phone.value.trim()) {
    error.value = 'Nhập email hoặc số điện thoại.';
    return;
  }

  saving.value = true;
  try {
    const { data } = await api.post('/users', {
      fullName: fullName.value.trim(),
      email: email.value.trim(),
      phone: phone.value.trim(),
      password: password.value,
    });
    createdName.value = data.fullName;
    fullName.value = '';
    email.value = '';
    phone.value = '';
    password.value = '';
    emit('created');
  } catch {
    error.value = 'Không thể tạo nhân viên. Kiểm tra thông tin và quyền tạo nhân viên.';
  } finally {
    saving.value = false;
  }
}
</script>
