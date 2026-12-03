<script lang="ts" setup>
import { motion } from "motion-v";

interface InputProps {
    defaultMail?: string;
    /** When true, removes fixed positioning so the component can be placed inline with other elements (e.g., in a footer) */
    inline?: boolean;
}

const props = withDefaults(defineProps<InputProps>(), {
    defaultMail: "",
    inline: false,
});

const { t } = useI18n();

const feedbackText = ref("");
const selectedRating = ref("");
const emailAddress = ref(props.defaultMail);
const isSubmitting = ref(false);
const isSubmitted = ref(false);
const errorMessage = ref("");
const attachments = ref<File[]>([]);

// Constants for attachment validation
const MAX_FILES = 2;
const MAX_FILE_SIZE_MB = 75;
const MAX_FILE_SIZE = MAX_FILE_SIZE_MB * 1024 * 1024; // 75MB in bytes

const ratings = [
    { emoji: "😕", value: "poor" },
    { emoji: "😐", value: "okay" },
    { emoji: "🙂", value: "good" },
    { emoji: "😀", value: "great" },
    { emoji: "🤩", value: "excellent" },
];

// Watch attachments to enforce max file limit
watch(
    attachments,
    (newFiles) => {
        if (newFiles.length > MAX_FILES) {
            attachments.value = newFiles.slice(0, MAX_FILES);
        }
    },
    { deep: true },
);

function validateAttachments(): string | null {
    // Check file count
    if (attachments.value.length > MAX_FILES) {
        return t("feedback.error_too_many_files", { maxFiles: MAX_FILES });
    }

    // Check file sizes
    for (const file of attachments.value) {
        if (file.size > MAX_FILE_SIZE) {
            return t("feedback.error_file_too_large", {
                maxSize: `${MAX_FILE_SIZE_MB}MB`,
                fileName: file.name,
            });
        }
    }

    return null;
}

async function submitFeedback() {
    // Clear any previous error
    errorMessage.value = "";

    // Validate attachments
    const attachmentError = validateAttachments();
    if (attachmentError) {
        errorMessage.value = attachmentError;
        return;
    }

    // Validate form using Zod schema
    const validationResult = bodySchema.safeParse({
        rating: selectedRating.value,
        message: feedbackText.value.trim(),
        email: emailAddress.value.trim(),
        attachments: [], // Will be filled after validation
    });

    if (!validationResult.success) {
        const fieldErrors = validationResult.error.flatten().fieldErrors;

        if (fieldErrors.email) {
            errorMessage.value = t("feedback.error_email_invalid");
        } else if (fieldErrors.message) {
            errorMessage.value = t("feedback.error_message_required");
        } else if (fieldErrors.rating) {
            errorMessage.value = t("feedback.error_rating_required");
        } else {
            errorMessage.value = t("feedback.error_validation");
        }
        return;
    }

    isSubmitting.value = true;
    const base64Attachments = await Promise.all(
        attachments.value.map(
            async (a) =>
                ({
                    base64: await blobToBase64(a),
                    fileName: a.name,
                }) as FeedbackAttachment,
        ),
    );

    try {
        await $fetch("/api/feedback", {
            method: "POST",
            body: {
                rating: selectedRating.value,
                message: feedbackText.value.trim(),
                email: emailAddress.value.trim(),
                attachments: base64Attachments,
            } as FeedbackBody,
            headers: {
                "Content-Type": "application/json",
            },
        });

        isSubmitting.value = false;
        isSubmitted.value = true;

        // Reset after a few seconds
        setTimeout(() => {
            resetForm();
        }, 3000);
    } catch (error) {
        isSubmitting.value = false;
        errorMessage.value = t("feedback.error_submit");
        console.error("Failed to submit feedback:", error);
    }
}

function resetForm() {
    feedbackText.value = "";
    selectedRating.value = "";
    emailAddress.value = props.defaultMail;
    isSubmitted.value = false;
    errorMessage.value = "";
    attachments.value = [];
}

function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
            const dataUrl = reader.result as string; // "data:<mime>;base64,AAAA..."
            const base64 = dataUrl.split(",")[1] as string; // remove "data:*/*;base64,"
            resolve(base64);
        };
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}
</script>

<template>
    <div
        id="feedback-control"
        :class="inline ? '' : 'fixed bottom-4 right-4 z-9999'"
    >
        <!-- The button sits at the bottom of the window, so the form opens
             upwards and never gets more room than the window has left:
             the fields scroll between a fixed title and a fixed send
             button, so both stay in reach on a phone or a low laptop. -->
        <UPopover
            :content="{ side: 'top', align: 'end' }"
            :ui="{
                content:
                    'flex max-h-(--reka-popover-content-available-height) w-[min(24rem,var(--reka-popover-content-available-width))] flex-col',
            }"
        >
            <template #default="{ open }">
                <UButton
                    color="secondary"
                    :aria-label="t('feedback.aria_label')"
                    icon="i-lucide-message-square"
                >
                    {{ t("feedback.button") }}
                </UButton>
            </template>

            <template #content="{ close }">
                <div class="flex min-h-0 flex-col">
                    <!-- Feedback Header -->
                    <div
                        class="flex items-center justify-between gap-2 px-4 pt-3 pb-2"
                    >
                        <h3 v-if="!isSubmitted" class="text-lg font-bold">
                            {{ t("feedback.title") }}
                        </h3>
                        <span v-else />
                        <UButton
                            icon="i-lucide-x"
                            color="neutral"
                            variant="ghost"
                            size="sm"
                            :aria-label="t('feedback.close')"
                            @click="
                                resetForm();
                                close();
                            "
                        />
                    </div>
                    <!-- Feedback Content -->
                    <template v-if="!isSubmitted">
                    <div
                        class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-3"
                    >

                        <div class="flex flex-col gap-3">
                            <p
                                class="text-sm font-medium text-gray-500 dark:text-gray-400"
                            >
                                {{ t("feedback.rating_label") }}
                            </p>
                            <div
                                class="flex items-center justify-between flex-wrap gap-2"
                            >
                                <motion.button
                                    v-for="rating in ratings"
                                    :key="rating.value"
                                    type="button"
                                    class="flex flex-col items-center gap-1 p-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-transparent cursor-pointer flex-1"
                                    :class="{
                                        'border-primary bg-primary/15':
                                            selectedRating === rating.value,
                                    }"
                                    :whileHover="{ scale: 1.05 }"
                                    :whilePress="{ scale: 0.95 }"
                                    @click="selectedRating = rating.value"
                                    :aria-label="
                                        t(`feedback.ratings.${rating.value}`)
                                    "
                                >
                                    <span class="text-xl leading-none">{{
                                        rating.emoji
                                    }}</span>
                                    <span
                                        class="text-[0.65rem] whitespace-nowrap text-gray-500 dark:text-gray-400"
                                        >{{
                                            t(
                                                `feedback.ratings.${rating.value}`,
                                            )
                                        }}</span
                                    >
                                </motion.button>
                            </div>
                        </div>

                        <div class="flex flex-col gap-2">
                            <label
                                for="feedback-text"
                                class="text-sm font-medium text-gray-500 dark:text-gray-400"
                                >{{ t("feedback.message_label") }}</label
                            >
                            <UTextarea
                                id="feedback-text"
                                v-model="feedbackText"
                                :placeholder="t('feedback.message_placeholder')"
                                :rows="4"
                            />
                        </div>

                        <div class="flex flex-col gap-2">
                            <label
                                for="feedback-email"
                                class="text-sm font-medium text-gray-500 dark:text-gray-400"
                                >{{ t("feedback.email_label") }}</label
                            >
                            <UInput
                                type="email"
                                id="feedback-email"
                                v-model="emailAddress"
                                :placeholder="t('feedback.email_placeholder')"
                            />
                            <small
                                class="text-[0.65rem] text-gray-500 dark:text-gray-400 inline-block mt-1"
                                >{{ t("feedback.email_help") }}</small
                            >
                        </div>

                        <div>
                            <label
                                for="feedback-attachments"
                                class="text-sm font-medium text-gray-500 dark:text-gray-400"
                                >{{ t("feedback.attachments_label") }}</label
                            >
                            <!-- Attachments leave the app for a GitHub
                                 issue, so the drop field itself says what
                                 must not go into it. -->
                            <UFileUpload
                                v-model="attachments"
                                multiple
                                layout="list"
                                class="min-h-28 [@media(min-height:800px)]:min-h-48"
                                icon="i-lucide-triangle-alert"
                                :label="t('feedback.sensitive_title')"
                                :description="t('feedback.sensitive_message')"
                                :ui="{
                                    avatar: 'bg-warning/15 *:text-warning',
                                    label: 'text-warning',
                                }"
                            />
                            <small
                                class="text-[0.65rem] text-gray-500 dark:text-gray-400 inline-block mt-1"
                                >{{
                                    t("feedback.attachments_help", {
                                        maxFiles: MAX_FILES,
                                        maxSize: `${MAX_FILE_SIZE_MB}MB`,
                                    })
                                }}</small
                            >
                        </div>

                    </div>

                    <!-- The error stands by the send button, where the eye
                         is after a click, not up in the scrolled fields. -->
                    <div class="flex flex-col gap-3 border-t border-default px-4 py-3">
                        <motion.div
                            v-if="errorMessage"
                            :initial="{ opacity: 0, x: -10 }"
                            :animate="{ opacity: 1, x: 0 }"
                            :exit="{ opacity: 0, x: 10 }"
                        >
                            <UAlert
                                icon="i-lucide-alert-circle"
                                color="error"
                                variant="soft"
                                :title="errorMessage"
                            />
                        </motion.div>
                        <motion.button
                            @click="submitFeedback"
                            :disabled="isSubmitting"
                            :whileHover="{ scale: isSubmitting ? 1 : 1.02 }"
                            :whilePress="{ scale: isSubmitting ? 1 : 0.98 }"
                            class="w-full"
                        >
                            <UButton
                                :disabled="isSubmitting"
                                :loading="isSubmitting"
                                icon="i-lucide-send"
                                block
                            >
                                {{
                                    isSubmitting
                                        ? t("feedback.submitting")
                                        : t("feedback.submit")
                                }}
                            </UButton>
                        </motion.button>
                    </div>
                    </template>

                    <motion.div
                        v-else
                        :initial="{ opacity: 0, scale: 0.8 }"
                        :animate="{ opacity: 1, scale: 1 }"
                        :transition="{
                            type: 'spring',
                            stiffness: 300,
                            damping: 20,
                        }"
                        class="flex flex-col items-center justify-center text-center min-h-[200px] gap-4 p-4"
                    >
                        <motion.div
                            :initial="{ scale: 0, rotate: -180 }"
                            :animate="{ scale: 1, rotate: 0 }"
                            :transition="{
                                type: 'spring',
                                stiffness: 200,
                                damping: 15,
                                delay: 0.1,
                            }"
                            class="w-16 h-16 rounded-full bg-green-500 text-white flex items-center justify-center text-3xl"
                        >
                            <UIcon name="i-lucide-check" class="w-10 h-10" />
                        </motion.div>
                        <motion.h3
                            :initial="{ opacity: 0, y: 10 }"
                            :animate="{ opacity: 1, y: 0 }"
                            :transition="{ delay: 0.2 }"
                            class="text-lg font-bold"
                        >
                            {{ t("feedback.success_title") }}
                        </motion.h3>
                        <motion.p
                            :initial="{ opacity: 0, y: 10 }"
                            :animate="{ opacity: 1, y: 0 }"
                            :transition="{ delay: 0.3 }"
                            class="text-sm text-gray-500 dark:text-gray-400"
                        >
                            {{ t("feedback.success_message") }}
                        </motion.p>
                    </motion.div>
                </div>
            </template>
        </UPopover>
    </div>
</template>
